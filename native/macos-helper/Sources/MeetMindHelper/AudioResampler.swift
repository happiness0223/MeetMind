import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import os

/// Reusable 16kHz mono Int16 PCM resampler and RMS meter.
/// Confined to a single serial queue per instance (or protected by caller queue).
public final class AudioResampler: @unchecked Sendable {
    public static let targetSampleRate: Double = 16_000.0
    public static let targetFormat: AVAudioFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 16_000.0,
        channels: 1,
        interleaved: true
    )!

    private var converter: AVAudioConverter?
    private var lastInputFormat: AVAudioFormat?

    public init() {}

    /// Converts an arbitrary AVAudioPCMBuffer to 16kHz mono Int16 PCM samples.
    public func convert(buffer inputBuffer: AVAudioPCMBuffer) -> [Int16] {
        let frameLength = inputBuffer.frameLength
        guard frameLength > 0 else { return [] }

        let inputFormat = inputBuffer.format
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else { return [] }

        // Fast path: already 16kHz mono Int16.
        if inputFormat.sampleRate == Self.targetSampleRate,
           inputFormat.channelCount == 1,
           inputFormat.commonFormat == .pcmFormatInt16,
           let channelData = inputBuffer.int16ChannelData
        {
            let count = Int(frameLength)
            return Array(UnsafeBufferPointer(start: channelData[0], count: count))
        }

        guard let activeConverter = ensureConverter(for: inputFormat) else {
            return []
        }

        let ratio = Self.targetSampleRate / inputFormat.sampleRate
        let outCapacity = AVAudioFrameCount(ceil(Double(frameLength) * ratio)) + 64
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: Self.targetFormat, frameCapacity: outCapacity) else {
            return []
        }

        // Box non-Sendable buffer for synchronous converter callback on current thread.
        let box = UncheckedPCMBufferBox(buffer: inputBuffer)
        var provided = false
        var error: NSError?

        let status = activeConverter.convert(to: outputBuffer, error: &error) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return box.buffer
        }

        guard error == nil,
              status == .haveData || status == .inputRanDry || status == .endOfStream,
              outputBuffer.frameLength > 0,
              let outPtr = outputBuffer.int16ChannelData
        else {
            return []
        }

        return Array(UnsafeBufferPointer(start: outPtr[0], count: Int(outputBuffer.frameLength)))
    }

    /// Converts a ScreenCaptureKit audio CMSampleBuffer to 16kHz mono Int16 PCM samples.
    public func convert(sampleBuffer: CMSampleBuffer) -> [Int16] {
        let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numSamples > 0,
              let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc),
              let inputFormat = AVAudioFormat(streamDescription: asbdPtr)
        else {
            return []
        }

        guard let pcmBuffer = AVAudioPCMBuffer(
            pcmFormat: inputFormat,
            frameCapacity: AVAudioFrameCount(numSamples)
        ) else {
            return []
        }
        pcmBuffer.frameLength = AVAudioFrameCount(numSamples)

        let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer,
            at: 0,
            frameCount: Int32(numSamples),
            into: pcmBuffer.mutableAudioBufferList
        )
        guard copyStatus == noErr else {
            return []
        }

        return convert(buffer: pcmBuffer)
    }

    /// Converts a CoreAudio IOProc AudioBufferList with known ASBD into 16kHz mono Int16 PCM samples.
    public func convert(audioBufferList: UnsafePointer<AudioBufferList>, asbd: AudioStreamBasicDescription) -> [Int16] {
        var mutableASBD = asbd
        guard mutableASBD.mSampleRate > 0,
              mutableASBD.mChannelsPerFrame > 0,
              let inputFormat = withUnsafePointer(to: &mutableASBD, { AVAudioFormat(streamDescription: $0) })
        else {
            return []
        }

        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audioBufferList))
        guard let firstBuf = srcList.first, firstBuf.mDataByteSize > 0 else {
            return []
        }

        let bytesPerFrame = max(1, Int(mutableASBD.mBytesPerFrame))
        let frameCount = Int(firstBuf.mDataByteSize) / bytesPerFrame
        guard frameCount > 0 else { return [] }

        guard let pcmBuffer = AVAudioPCMBuffer(
            pcmFormat: inputFormat,
            frameCapacity: AVAudioFrameCount(frameCount)
        ) else {
            return []
        }
        pcmBuffer.frameLength = AVAudioFrameCount(frameCount)

        let dstList = UnsafeMutableAudioBufferListPointer(pcmBuffer.mutableAudioBufferList)
        let bufferCount = min(srcList.count, dstList.count)
        for i in 0..<bufferCount {
            guard let srcData = srcList[i].mData, let dstData = dstList[i].mData else { continue }
            let copyBytes = min(Int(srcList[i].mDataByteSize), Int(dstList[i].mDataByteSize))
            if copyBytes > 0 {
                memcpy(dstData, srcData, copyBytes)
            }
        }

        return convert(buffer: pcmBuffer)
    }

    public func reset() {
        converter?.reset()
        converter = nil
        lastInputFormat = nil
    }

    /// Computes RMS level in dBFS clamped to [-60.0, 0.0].
    public static func computeRmsDb(samples: [Int16]) -> Double {
        guard !samples.isEmpty else { return -60.0 }
        var sumSq: Double = 0.0
        for s in samples {
            let norm = Double(s) / 32768.0
            sumSq += norm * norm
        }
        let rms = sqrt(sumSq / Double(samples.count))
        if !rms.isFinite || rms <= 1e-6 {
            return -60.0
        }
        let db = 20.0 * log10(rms)
        if !db.isFinite { return -60.0 }
        return max(-60.0, min(0.0, db))
    }

    private func ensureConverter(for inputFormat: AVAudioFormat) -> AVAudioConverter? {
        if let existing = converter,
           let last = lastInputFormat,
           formatsEqual(last, inputFormat)
        {
            return existing
        }
        guard let created = AVAudioConverter(from: inputFormat, to: Self.targetFormat) else {
            return nil
        }
        if inputFormat.channelCount > 1 {
            created.downmix = true
        }
        converter = created
        lastInputFormat = inputFormat
        return created
    }

    private func formatsEqual(_ lhs: AVAudioFormat, _ rhs: AVAudioFormat) -> Bool {
        lhs.sampleRate == rhs.sampleRate &&
            lhs.channelCount == rhs.channelCount &&
            lhs.commonFormat == rhs.commonFormat &&
            lhs.isInterleaved == rhs.isInterleaved
    }
}

private final class UncheckedPCMBufferBox: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
    init(buffer: AVAudioPCMBuffer) {
        self.buffer = buffer
    }
}

/// Thread-safe bounded dual-track 16kHz mono PCM mixer feeding the video.mp4 AAC encoder.
public final class AudioMixBuffer: @unchecked Sendable {
    private static let maxBufferedSamples = 16_000 / 2 // 500ms cap per track

    private struct State {
        var sysSamples: [Int16] = []
        var micSamples: [Int16] = []
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    public init() {}

    public func pushSys(_ samples: [Int16]) {
        guard !samples.isEmpty else { return }
        lock.withLock { state in
            state.sysSamples.append(contentsOf: samples)
            if state.sysSamples.count > Self.maxBufferedSamples {
                state.sysSamples.removeFirst(state.sysSamples.count - Self.maxBufferedSamples)
            }
        }
    }

    public func pushMic(_ samples: [Int16]) {
        guard !samples.isEmpty else { return }
        lock.withLock { state in
            state.micSamples.append(contentsOf: samples)
            if state.micSamples.count > Self.maxBufferedSamples {
                state.micSamples.removeFirst(state.micSamples.count - Self.maxBufferedSamples)
            }
        }
    }

    /// Pops and mixes `count` samples (zero-padding any track that is currently silent/empty).
    public func popMixed(count: Int) -> [Int16] {
        guard count > 0 else { return [] }
        return lock.withLock { state in
            let sysCount = min(count, state.sysSamples.count)
            let micCount = min(count, state.micSamples.count)

            var mixed = Array<Int16>(repeating: 0, count: count)
            for i in 0..<count {
                let s = i < sysCount ? Int32(state.sysSamples[i]) : 0
                let m = i < micCount ? Int32(state.micSamples[i]) : 0
                let sum = s + m
                if sum > Int32(Int16.max) {
                    mixed[i] = Int16.max
                } else if sum < Int32(Int16.min) {
                    mixed[i] = Int16.min
                } else {
                    mixed[i] = Int16(sum)
                }
            }

            if sysCount > 0 { state.sysSamples.removeFirst(sysCount) }
            if micCount > 0 { state.micSamples.removeFirst(micCount) }
            return mixed
        }
    }

    public func clear() {
        lock.withLock { state in
            state.sysSamples.removeAll(keepingCapacity: false)
            state.micSamples.removeAll(keepingCapacity: false)
        }
    }
}
