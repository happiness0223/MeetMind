import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import os
import ScreenCaptureKit
import VideoToolbox

/// ScreenCaptureKit + AVAssetWriter fMP4 engine for `video_audio` mode (#7 P0-4, P0-5).
/// - ONLY invoked during `start_capture(mode: "video_audio")` and `switch_target` (NEVER in detection!).
/// - Fixed GPU canvas (`scalesToFit = true`) supports seamless `updateContentFilter` without recreating AVAssetWriter.
/// - Filters `.screen` sample buffers strictly by `SCStreamFrameInfo.status == .complete`.
/// - Writes crash-resilient fragmented MP4 (`movieFragmentInterval = fragmentIntervalSec`); NEVER uses SCRecordingOutput.
/// - Zero cross-actor CMSampleBuffer hops: `.screen` runs directly on `videoWriterQueue`, `.audio` on `sckAudioQueue`.
public final class ScreenCaptureEngine: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    public typealias WarningHandler = @Sendable (_ code: String, _ message: String) -> Void
    public typealias ErrorHandler = @Sendable (_ code: String, _ message: String, _ recoverable: Bool) -> Void
    public typealias StreamTerminatedHandler = @Sendable (_ code: String, _ message: String) -> Void

    public struct StartResult: Sendable {
        public let currentSource: String
    }

    public struct SwitchResult: Sendable {
        public let currentSource: String
        public let reason: String
    }

    public struct MetricsSnapshot: Sendable {
        public let videoFrames: Int64
        public let droppedFrames: Int64
    }

    private struct MetricsState {
        var videoFrames: Int64 = 0
        var droppedFrames: Int64 = 0
        var firstVideoFrameOffsetMs: Int64?
        var lastCheckpointMonotonicNs: UInt64 = 0
        var driftCheckpoints: [DriftCheckpoint] = []
    }

    private let lifecycleQueue = DispatchQueue(label: "com.meetmind.helper.sck.lifecycle", qos: .userInitiated)
    private let videoWriterQueue = DispatchQueue(label: "com.meetmind.helper.sck.writer", qos: .userInitiated)
    private let sckAudioQueue = DispatchQueue(label: "com.meetmind.helper.sck.audio", qos: .userInitiated)

    private let metricsLock = OSAllocatedUnfairLock(initialState: MetricsState())
    private let io: ProtocolIO
    private let audioResampler = AudioResampler()
    public let audioMixer = AudioMixBuffer()

    private var stream: SCStream?
    private var isStreaming: Bool = false
    private var videoURL: URL?
    private var t0MonotonicNs: UInt64 = 0
    private var activeStreamConfig: SCStreamConfiguration?
    private var activeExcludeOwnPid: Int32?
    private var recoveryAttempts: Int = 0

    // Owned exclusively by `videoWriterQueue`:
    private var assetWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var pixelBufferAdaptor: AVAssetWriterInputPixelBufferAdaptor?
    private var audioInput: AVAssetWriterInput?
    private var pcmFormatDesc: CMAudioFormatDescription?
    private var audioMixTimer: DispatchSourceTimer?
    private var hasStartedWriterSession: Bool = false
    private var writerSessionStartNs: UInt64 = 0
    private var lastVideoPtsNs: Int64 = -1
    private var mixedAudioSamplesEmitted: Int64 = 0
    private var audioChunksWritten: Int64 = 0
    private var loggedVideoAppendFailure: Bool = false

    // Owned by `sckAudioQueue` (set before starting stream, cleared after stopping):
    private var sysWavWriter: WavWriter?
    private var onWarning: WarningHandler?
    private var onError: ErrorHandler?
    private var onStreamTerminated: StreamTerminatedHandler?

    public init(io: ProtocolIO) {
        self.io = io
        super.init()
    }

    public func start(
        outputVideoURL: URL,
        target: CaptureTarget,
        videoConfig: VideoCaptureConfig,
        excludeOwnPid: Int32?,
        t0MonotonicNs: UInt64,
        sysWavWriter: WavWriter,
        onWarning: @escaping WarningHandler,
        onError: @escaping ErrorHandler,
        onStreamTerminated: StreamTerminatedHandler? = nil
    ) -> StartResult? {
        lifecycleQueue.sync {
            self.t0MonotonicNs = t0MonotonicNs
            self.videoURL = outputVideoURL
            self.sysWavWriter = sysWavWriter
            self.onWarning = onWarning
            self.onError = onError
            self.onStreamTerminated = onStreamTerminated
            self.audioResampler.reset()
            self.audioMixer.clear()
            metricsLock.withLock { state in
                state = MetricsState()
            }

            // Fetch SCShareableContent ONLY here in active video_audio capture (30s timeout for first-time TCC dialog).
            let contentResult = fetchShareableContentSync(timeoutSeconds: 30)
            guard let content = contentResult.content else {
                let errMsg = contentResult.errorMessage ?? "Unable to access ScreenCaptureKit shareable content."
                io.logError("SCShareableContent failed: \(errMsg)")
                ProcessProbe.markScreenRecordingDenied(reason: errMsg)
                onError("PERMISSION_DENIED_SCREEN", errMsg, true)
                return nil
            }

            let resolved = resolveContentFilter(
                content: content,
                target: target,
                excludeOwnPid: excludeOwnPid
            )
            guard let filter = resolved.filter else {
                onError("DEVICE_ERROR", "No capturable display or window found.", true)
                return nil
            }

            if resolved.fellBackToDisplay && resolved.hadExplicitTarget {
                onWarning(
                    "window_fallback_fullscreen",
                    "Target meeting window not found or collapsed; capturing primary display excluding MeetMind HUD."
                )
            }

            // Set up AVAssetWriter for crash-resilient fragmented MP4.
            let writerReady = videoWriterQueue.sync {
                setupAssetWriterLocked(outputURL: outputVideoURL, videoConfig: videoConfig)
            }
            guard writerReady else {
                onError("INTERNAL_ERROR", "Failed to initialize AVAssetWriter fMP4 pipeline.", true)
                return nil
            }

            // Configure fixed GPU canvas so switch_target never changes pixel buffer dimensions mid-file.
            let streamConfig = SCStreamConfiguration()
            streamConfig.width = videoConfig.width
            streamConfig.height = videoConfig.height
            streamConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(videoConfig.fps))
            streamConfig.scalesToFit = true
            streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
            streamConfig.capturesAudio = true
            streamConfig.excludesCurrentProcessAudio = true
            streamConfig.sampleRate = 48_000
            streamConfig.channelCount = 2
            streamConfig.queueDepth = 6

            let newStream = SCStream(filter: filter, configuration: streamConfig, delegate: self)
            do {
                try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoWriterQueue)
                try newStream.addStreamOutput(self, type: .audio, sampleHandlerQueue: sckAudioQueue)
            } catch {
                io.logError("Failed to add SCStream outputs: \(error)")
                _ = finishWriterSync(cancelOnly: true)
                onError("INTERNAL_ERROR", "Failed to attach SCStream outputs: \(error.localizedDescription)", true)
                return nil
            }

            let startErr = startStreamSync(newStream)
            if let startErr {
                io.logError("SCStream.startCapture failed: \(startErr)")
                _ = finishWriterSync(cancelOnly: true)
                let denied = isPermissionError(startErr)
                if denied {
                    ProcessProbe.markScreenRecordingDenied(reason: startErr.localizedDescription)
                }
                let code = denied ? "PERMISSION_DENIED_SCREEN" : "STREAM_SYSTEM_STOPPED"
                onError(code, "Failed to start ScreenCaptureKit stream: \(startErr.localizedDescription)", true)
                return nil
            }

            let sessionStartNs = OutgoingEvent.monotonicNowNs()
            self.stream = newStream
            self.isStreaming = true
            ProcessProbe.markScreenRecordingGranted()
            self.activeStreamConfig = streamConfig
            self.activeExcludeOwnPid = excludeOwnPid
            self.recoveryAttempts = 0

            // Anchor video PTS and mixed AAC audio timer together right after SCStream starts
            // so first-time TCC consent delays never introduce A/V lip-sync offset in video.mp4.
            videoWriterQueue.sync {
                self.writerSessionStartNs = sessionStartNs
                self.audioMixer.clear()
                self.startAudioMixTimerLocked()
            }

            io.logError("ScreenCaptureEngine started (\(videoConfig.width)x\(videoConfig.height)@\(videoConfig.fps)fps, fragment=\(videoConfig.fragmentIntervalSec)s, source=\(resolved.currentSource)).")
            return StartResult(currentSource: resolved.currentSource)
        }
    }

    /// Updates SCContentFilter in-place WITHOUT recreating AVAssetWriter.
    public func switchTarget(target: CaptureTarget, excludeOwnPid: Int32?) -> SwitchResult? {
        lifecycleQueue.sync {
            guard isStreaming, let activeStream = stream else {
                return nil
            }

            let contentResult = fetchShareableContentSync(timeoutSeconds: 5)
            guard let content = contentResult.content else {
                io.logError("switchTarget: SCShareableContent failed: \(contentResult.errorMessage ?? "unknown")")
                return nil
            }

            let resolved = resolveContentFilter(
                content: content,
                target: target,
                excludeOwnPid: excludeOwnPid
            )
            guard let newFilter = resolved.filter else {
                return nil
            }

            let updateErr = updateFilterSync(stream: activeStream, filter: newFilter)
            if let updateErr {
                io.logError("SCStream.updateContentFilter failed: \(updateErr)")
                return nil
            }

            let reason = resolved.fellBackToDisplay ? "fallback_fullscreen" : "target_window_updated"
            io.logError("SCStream content filter updated -> \(resolved.currentSource) (\(reason)).")
            return SwitchResult(currentSource: resolved.currentSource, reason: reason)
        }
    }

    public func currentMetrics() -> MetricsSnapshot {
        metricsLock.withLock { state in
            MetricsSnapshot(videoFrames: state.videoFrames, droppedFrames: state.droppedFrames)
        }
    }

    /// Stops SCStream and synchronously finalizes AVAssetWriter (`finishWriting`).
    /// Returns ManifestTrackInfo if video.mp4 was validly written to disk.
    public func stop() -> ManifestTrackInfo? {
        lifecycleQueue.sync {
            let activeStream = self.stream
            let wasStreaming = self.isStreaming
            self.isStreaming = false
            self.stream = nil
            self.activeStreamConfig = nil
            self.activeExcludeOwnPid = nil
            self.recoveryAttempts = 0

            if wasStreaming, let activeStream {
                stopStreamSync(activeStream)
            }

            // Drain audio queue before detaching writer reference.
            sckAudioQueue.sync {
                self.sysWavWriter = nil
            }

            let finalizedOK = finishWriterSync(cancelOnly: false)
            self.audioMixer.clear()

            guard finalizedOK, let url = self.videoURL else {
                return nil
            }

            let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
            let fileSize = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
            guard fileSize > 0 else {
                try? FileManager.default.removeItem(at: url)
                return nil
            }

            let trackInfo = metricsLock.withLock { state in
                ManifestTrackInfo(
                    relPath: "video.mp4",
                    firstFrameOffsetMs: state.firstVideoFrameOffsetMs ?? 0,
                    sampleRate: nil,
                    channels: nil,
                    codec: "h264",
                    driftCheckpoints: state.driftCheckpoints
                )
            }
            io.logError("ScreenCaptureEngine finalized video.mp4 (\(fileSize) bytes, frames=\(currentMetrics().videoFrames)).")
            return trackInfo
        }
    }

    // MARK: - SCStreamOutput

    public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard CMSampleBufferIsValid(sampleBuffer) else { return }

        switch type {
        case .screen:
            handleScreenSampleBufferLocked(sampleBuffer)
        case .audio:
            handleAudioSampleBuffer(sampleBuffer)
        case .microphone:
            break
        @unknown default:
            break
        }
    }

    // MARK: - SCStreamDelegate

    public func stream(_ stream: SCStream, didStopWithError error: any Error) {
        io.logError("SCStream stopped unexpectedly with error: \(error)")
        let nsErr = error as NSError
        let isUserDeclined = nsErr.domain == SCStreamErrorDomain && nsErr.code == SCStreamError.userDeclined.rawValue
        let isUserStopped = nsErr.domain == SCStreamErrorDomain && nsErr.code == SCStreamError.userStopped.rawValue

        if !isUserDeclined && !isUserStopped {
            let stoppedStreamId = ObjectIdentifier(stream)
            lifecycleQueue.async { [weak self] in
                guard let self,
                      self.isStreaming,
                      let currentStream = self.stream,
                      ObjectIdentifier(currentStream) == stoppedStreamId
                else {
                    return
                }
                if self.attemptFullscreenStreamRecoveryLocked() {
                    return
                }
                let message = "ScreenCaptureKit stream stopped: \(error.localizedDescription)"
                if let onStreamTerminated = self.onStreamTerminated {
                    onStreamTerminated("STREAM_SYSTEM_STOPPED", message)
                } else {
                    self.onError?("STREAM_SYSTEM_STOPPED", message, true)
                }
            }
            return
        }

        let code = isUserStopped ? "STREAM_USER_STOPPED" : "PERMISSION_DENIED_SCREEN"
        let message = "ScreenCaptureKit stream stopped: \(error.localizedDescription)"
        if isUserDeclined {
            ProcessProbe.markScreenRecordingDenied(reason: error.localizedDescription)
        }
        if let onStreamTerminated = self.onStreamTerminated {
            onStreamTerminated(code, message)
        } else {
            onError?(code, message, true)
        }
    }

    /// Automatically falls back to full display capture onto the active AVAssetWriter when a
    /// captured meeting window closes/hides (e.g. entering Tencent Meeting screen-share mode).
    private func attemptFullscreenStreamRecoveryLocked() -> Bool {
        guard isStreaming,
              recoveryAttempts < 3,
              let config = activeStreamConfig
        else {
            return false
        }
        recoveryAttempts += 1

        let contentResult = fetchShareableContentSync(timeoutSeconds: 5)
        guard let content = contentResult.content else {
            io.logError("SCStream recovery failed to fetch SCShareableContent: \(contentResult.errorMessage ?? "unknown")")
            return false
        }

        let fallbackTarget = CaptureTarget(pids: [], bundleIds: [], windowId: nil, fallbackDisplay: true)
        let resolved = resolveContentFilter(
            content: content,
            target: fallbackTarget,
            excludeOwnPid: activeExcludeOwnPid
        )
        guard let filter = resolved.filter else {
            return false
        }

        let recoveredStream = SCStream(filter: filter, configuration: config, delegate: self)
        do {
            try recoveredStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoWriterQueue)
            try recoveredStream.addStreamOutput(self, type: .audio, sampleHandlerQueue: sckAudioQueue)
        } catch {
            io.logError("SCStream recovery failed to attach outputs: \(error)")
            return false
        }

        if let startErr = startStreamSync(recoveredStream) {
            io.logError("SCStream recovery startCapture failed: \(startErr)")
            return false
        }

        self.stream = recoveredStream
        io.logError("SCStream recovered automatically -> \(resolved.currentSource) (attempt \(recoveryAttempts)).")
        io.emit(.targetChanged(
            currentSource: resolved.currentSource,
            reason: "stream_recovered_fullscreen",
            reqId: nil
        ))
        return true
    }

    // MARK: - Video & Audio Sample Processing

    /// Executes strictly on `videoWriterQueue`.
    private func handleScreenSampleBufferLocked(_ sampleBuffer: CMSampleBuffer) {
        // CRITICAL: Filter frames strictly by SCStreamFrameInfo.status == .complete.
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let first = attachments.first,
              let statusRaw = first[.status] as? Int,
              statusRaw == SCFrameStatus.complete.rawValue
        else {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let writer = assetWriter,
              let vInput = videoInput,
              let adaptor = pixelBufferAdaptor,
              writer.status == .writing
        else {
            return
        }

        let nowNs = OutgoingEvent.monotonicNowNs()
        let anchorNs = writerSessionStartNs > 0 ? writerSessionStartNs : t0MonotonicNs
        let videoElapsedNs = Int64(nowNs >= anchorNs ? (nowNs - anchorNs) : 0)
        let ptsNs = max(videoElapsedNs, lastVideoPtsNs + 1_000_000) // strictly monotonic (+1ms min)
        let manifestElapsedMs = Int64(nowNs >= t0MonotonicNs ? (nowNs - t0MonotonicNs) : 0) / 1_000_000

        if !hasStartedWriterSession {
            writer.startSession(atSourceTime: .zero)
            hasStartedWriterSession = true
        }

        guard vInput.isReadyForMoreMediaData else {
            metricsLock.withLock { $0.droppedFrames += 1 }
            return
        }

        let pts = CMTime(value: ptsNs, timescale: 1_000_000_000)

        if adaptor.append(pixelBuffer, withPresentationTime: pts) {
            lastVideoPtsNs = ptsNs
            metricsLock.withLock { state in
                if state.firstVideoFrameOffsetMs == nil {
                    state.firstVideoFrameOffsetMs = manifestElapsedMs
                    state.lastCheckpointMonotonicNs = nowNs
                }
                state.videoFrames += 1
                if nowNs >= state.lastCheckpointMonotonicNs,
                   (nowNs - state.lastCheckpointMonotonicNs) >= 30_000_000_000
                {
                    state.driftCheckpoints.append(
                        DriftCheckpoint(
                            monotonicNs: String(nowNs),
                            sampleCount: state.videoFrames,
                            elapsedMs: manifestElapsedMs
                        )
                    )
                    state.lastCheckpointMonotonicNs = nowNs
                }
            }
        } else {
            if !loggedVideoAppendFailure {
                loggedVideoAppendFailure = true
                io.logError("AVAssetWriter video append failed (status=\(writer.status.rawValue), error=\(writer.error.map { String(describing: $0) } ?? "none")).")
            }
            metricsLock.withLock { $0.droppedFrames += 1 }
        }
    }

    /// Executes strictly on `sckAudioQueue`.
    private func handleAudioSampleBuffer(_ sampleBuffer: CMSampleBuffer) {
        let nowNs = OutgoingEvent.monotonicNowNs()
        let pcm16 = audioResampler.convert(sampleBuffer: sampleBuffer)
        guard !pcm16.isEmpty else { return }
        sysWavWriter?.writeSamples(pcm16, nowMonotonicNs: nowNs)
        audioMixer.pushSys(pcm16)
    }

    /// Executes strictly on `videoWriterQueue`.
    private func setupAssetWriterLocked(outputURL: URL, videoConfig: VideoCaptureConfig) -> Bool {
        if configureAndStartAssetWriterLocked(outputURL: outputURL, videoConfig: videoConfig, includeAudio: true) {
            return true
        }
        io.logError("Retrying AVAssetWriter without muxed AAC audio track so video.mp4 recording still proceeds.")
        return configureAndStartAssetWriterLocked(outputURL: outputURL, videoConfig: videoConfig, includeAudio: false)
    }

    private func configureAndStartAssetWriterLocked(
        outputURL: URL,
        videoConfig: VideoCaptureConfig,
        includeAudio: Bool
    ) -> Bool {
        try? FileManager.default.removeItem(at: outputURL)

        let writer: AVAssetWriter
        do {
            writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
        } catch {
            io.logError("AVAssetWriter init failed: \(error)")
            return false
        }

        // Crash-resilient fragmented MP4 every `fragmentIntervalSec` (default 5s).
        writer.movieFragmentInterval = CMTime(
            seconds: Double(videoConfig.fragmentIntervalSec),
            preferredTimescale: 600
        )
        writer.shouldOptimizeForNetworkUse = false

        let videoSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: videoConfig.width,
            AVVideoHeightKey: videoConfig.height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: videoConfig.bitrateBps,
                AVVideoExpectedSourceFrameRateKey: videoConfig.fps,
                AVVideoMaxKeyFrameIntervalKey: max(videoConfig.fps * 2, 12),
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoAllowFrameReorderingKey: false
            ]
        ]

        let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        vInput.expectsMediaDataInRealTime = true
        guard writer.canAdd(vInput) else {
            io.logError("AVAssetWriter cannot add H.264 video input.")
            return false
        }
        writer.add(vInput)

        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: vInput,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
            ]
        )

        var attachedAudioInput: AVAssetWriterInput?
        var attachedFormatDesc: CMAudioFormatDescription?

        if includeAudio {
            // CoreAudio AAC-LC caps 16kHz mono at 32kbps; 64kbps fails startWriting with -11861/-12651.
            let audioSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000
            ]

            var asbd = AudioStreamBasicDescription(
                mSampleRate: 16_000.0,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
                mBytesPerPacket: 2,
                mFramesPerPacket: 1,
                mBytesPerFrame: 2,
                mChannelsPerFrame: 1,
                mBitsPerChannel: 16,
                mReserved: 0
            )
            var formatDesc: CMAudioFormatDescription?
            let fmtStatus = CMAudioFormatDescriptionCreate(
                allocator: kCFAllocatorDefault,
                asbd: &asbd,
                layoutSize: 0,
                layout: nil,
                magicCookieSize: 0,
                magicCookie: nil,
                extensions: nil,
                formatDescriptionOut: &formatDesc
            )

            let aInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings, sourceFormatHint: formatDesc)
            aInput.expectsMediaDataInRealTime = true
            if fmtStatus == noErr, writer.canAdd(aInput) {
                writer.add(aInput)
                attachedAudioInput = aInput
                attachedFormatDesc = formatDesc
            } else {
                io.logError("AVAssetWriter could not attach AAC audio input; continuing with video-only MP4.")
            }
        }

        guard writer.startWriting() else {
            io.logError("AVAssetWriter.startWriting(includeAudio=\(includeAudio)) failed: \(writer.error.map { String(describing: $0) } ?? "unknown")")
            return false
        }

        self.assetWriter = writer
        self.videoInput = vInput
        self.pixelBufferAdaptor = adaptor
        self.audioInput = attachedAudioInput
        self.pcmFormatDesc = attachedFormatDesc
        self.hasStartedWriterSession = false
        self.writerSessionStartNs = 0
        self.lastVideoPtsNs = -1
        self.mixedAudioSamplesEmitted = 0
        self.audioChunksWritten = 0
        self.loggedVideoAppendFailure = false
        return true
    }

    /// Periodic 40ms timer on `videoWriterQueue` feeding mixed sys+mic 16kHz PCM -> AAC track in video.mp4.
    private func startAudioMixTimerLocked() {
        stopAudioMixTimerLocked()

        let timer = DispatchSource.makeTimerSource(queue: videoWriterQueue)
        timer.schedule(deadline: .now() + .milliseconds(40), repeating: .milliseconds(40))
        timer.setEventHandler { [weak self] in
            self?.drainMixedAudioChunkLocked()
        }
        timer.resume()
        self.audioMixTimer = timer
    }

    private func stopAudioMixTimerLocked() {
        audioMixTimer?.cancel()
        audioMixTimer = nil
    }

    private func drainMixedAudioChunkLocked() {
        guard let writer = assetWriter,
              let aInput = audioInput,
              let fmtDesc = pcmFormatDesc,
              writer.status == .writing,
              aInput.isReadyForMoreMediaData
        else {
            return
        }

        let chunkSamples = 640 // 40ms @ 16kHz
        let mixed = audioMixer.popMixed(count: chunkSamples)

        if !hasStartedWriterSession {
            writer.startSession(atSourceTime: .zero)
            hasStartedWriterSession = true
        }

        let pts = CMTime(value: mixedAudioSamplesEmitted, timescale: 16_000)
        guard let sampleBuf = makePcmSampleBuffer(samples: mixed, formatDescription: fmtDesc, pts: pts) else {
            return
        }

        if aInput.append(sampleBuf) {
            mixedAudioSamplesEmitted += Int64(mixed.count)
            audioChunksWritten += 1
        }
    }

    private func makePcmSampleBuffer(
        samples: [Int16],
        formatDescription: CMAudioFormatDescription,
        pts: CMTime
    ) -> CMSampleBuffer? {
        let byteCount = samples.count * MemoryLayout<Int16>.size
        guard byteCount > 0 else { return nil }

        var blockBuffer: CMBlockBuffer?
        let createStatus = CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault,
            memoryBlock: nil,
            blockLength: byteCount,
            blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil,
            offsetToData: 0,
            dataLength: byteCount,
            flags: 0,
            blockBufferOut: &blockBuffer
        )
        guard createStatus == kCMBlockBufferNoErr, let blockBuffer else {
            return nil
        }

        let assureStatus = CMBlockBufferAssureBlockMemory(blockBuffer)
        guard assureStatus == kCMBlockBufferNoErr else { return nil }

        let replaceStatus = samples.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return OSStatus(-1) }
            return CMBlockBufferReplaceDataBytes(
                with: base,
                blockBuffer: blockBuffer,
                offsetIntoDestination: 0,
                dataLength: byteCount
            )
        }
        guard replaceStatus == kCMBlockBufferNoErr else { return nil }

        var sampleBuffer: CMSampleBuffer?
        let sbStatus = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: blockBuffer,
            formatDescription: formatDescription,
            sampleCount: samples.count,
            presentationTimeStamp: pts,
            packetDescriptions: nil,
            sampleBufferOut: &sampleBuffer
        )
        guard sbStatus == noErr else { return nil }
        return sampleBuffer
    }

    private func finishWriterSync(cancelOnly: Bool) -> Bool {
        let writerToFinish: AVAssetWriter? = videoWriterQueue.sync {
            stopAudioMixTimerLocked()

            guard let writer = self.assetWriter else {
                return nil
            }
            let vInput = self.videoInput
            let aInput = self.audioInput
            let started = self.hasStartedWriterSession
            let frames = self.metricsLock.withLock { $0.videoFrames }
            let chunks = self.audioChunksWritten

            self.assetWriter = nil
            self.videoInput = nil
            self.pixelBufferAdaptor = nil
            self.audioInput = nil
            self.pcmFormatDesc = nil
            self.hasStartedWriterSession = false

            if cancelOnly || writer.status != .writing || !started || (frames == 0 && chunks == 0) {
                writer.cancelWriting()
                if let url = self.videoURL {
                    try? FileManager.default.removeItem(at: url)
                }
                return nil
            }

            vInput?.markAsFinished()
            aInput?.markAsFinished()
            return writer
        }

        guard let writer = writerToFinish else {
            return false
        }

        let sema = DispatchSemaphore(value: 0)
        writer.finishWriting {
            sema.signal()
        }
        let waitResult = sema.wait(timeout: .now() + .seconds(15))
        if waitResult == .timedOut {
            io.logError("AVAssetWriter.finishWriting timed out after 15s.")
            return false
        }
        if writer.status != .completed {
            io.logError("AVAssetWriter finished with status=\(writer.status.rawValue), error=\(writer.error?.localizedDescription ?? "none")")
            return false
        }
        return true
    }

    // MARK: - SCShareableContent & Filter Resolution

    private struct ResolvedFilter {
        let filter: SCContentFilter?
        let currentSource: String
        let fellBackToDisplay: Bool
        let hadExplicitTarget: Bool
    }

    private func resolveContentFilter(
        content: SCShareableContent,
        target: CaptureTarget,
        excludeOwnPid: Int32?
    ) -> ResolvedFilter {
        let hadExplicitTarget = target.windowId != nil || !target.pids.isEmpty || !target.bundleIds.isEmpty

        // 1. Exact windowId match (must be on-screen and non-collapsed >= 400x200).
        if let requestedWinId = target.windowId,
           let matched = content.windows.first(where: {
               $0.windowID == requestedWinId &&
                   $0.isOnScreen &&
                   $0.frame.width >= 400 &&
                   $0.frame.height >= 200
           })
        {
            return ResolvedFilter(
                filter: SCContentFilter(desktopIndependentWindow: matched),
                currentSource: "window:\(matched.windowID)",
                fellBackToDisplay: false,
                hadExplicitTarget: hadExplicitTarget
            )
        }

        // 2. Largest non-collapsed layer-0 window matching target.pids or target.bundleIds.
        let pidSet = Set(target.pids.filter { $0 > 0 })
        let bundleSet = Set(target.bundleIds.map { $0.lowercased() }.filter { !$0.isEmpty })

        if !pidSet.isEmpty || !bundleSet.isEmpty {
            let candidates = content.windows.filter { win in
                guard win.isOnScreen,
                      win.windowLayer == 0,
                      win.frame.width >= 400,
                      win.frame.height >= 200,
                      let app = win.owningApplication
                else {
                    return false
                }
                if pidSet.contains(app.processID) { return true }
                if !app.bundleIdentifier.isEmpty && bundleSet.contains(app.bundleIdentifier.lowercased()) {
                    return true
                }
                return false
            }

            if let largest = candidates.max(by: { ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height) }) {
                return ResolvedFilter(
                    filter: SCContentFilter(desktopIndependentWindow: largest),
                    currentSource: "window:\(largest.windowID)",
                    fellBackToDisplay: false,
                    hadExplicitTarget: hadExplicitTarget
                )
            }
        }

        // 3. Fullscreen display fallback excluding MeetMind's own HUD/Electron PID.
        guard target.fallbackDisplay || !hadExplicitTarget else {
            return ResolvedFilter(filter: nil, currentSource: "none", fellBackToDisplay: false, hadExplicitTarget: hadExplicitTarget)
        }

        let mainDisplayId = CGMainDisplayID()
        let display = content.displays.first(where: { $0.displayID == mainDisplayId }) ?? content.displays.first
        guard let display else {
            return ResolvedFilter(filter: nil, currentSource: "none", fellBackToDisplay: false, hadExplicitTarget: hadExplicitTarget)
        }

        let ownPids = Set([getpid(), excludeOwnPid ?? -1].filter { $0 > 0 })
        let excludedApps = content.applications.filter { ownPids.contains($0.processID) }
        let filter = SCContentFilter(
            display: display,
            excludingApplications: excludedApps,
            exceptingWindows: []
        )

        return ResolvedFilter(
            filter: filter,
            currentSource: "display:\(display.displayID)",
            fellBackToDisplay: true,
            hadExplicitTarget: hadExplicitTarget
        )
    }

    /// Active ScreenCaptureKit TCC probe invoked only by explicit user `request_permission`.
    public static func probeScreenCaptureAccess(timeoutSeconds: Int = 5) -> (granted: Bool, errorMessage: String?) {
        let result = fetchShareableContentSync(timeoutSeconds: timeoutSeconds)
        if result.content != nil {
            return (true, nil)
        }
        return (false, result.errorMessage ?? "Unable to access ScreenCaptureKit shareable content.")
    }

    private func fetchShareableContentSync(timeoutSeconds: Int) -> (content: SCShareableContent?, errorMessage: String?) {
        Self.fetchShareableContentSync(timeoutSeconds: timeoutSeconds)
    }

    private static func fetchShareableContentSync(timeoutSeconds: Int) -> (content: SCShareableContent?, errorMessage: String?) {
        let box = ShareableContentBox()
        let sema = DispatchSemaphore(value: 0)

        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
            box.set(content: content, error: error)
            sema.signal()
        }

        let waited = sema.wait(timeout: .now() + .seconds(timeoutSeconds))
        if waited == .timedOut {
            return (nil, "Timed out waiting for ScreenCaptureKit shareable content (Screen Recording permission may be missing or blocked).")
        }
        return box.take()
    }

    private func startStreamSync(_ stream: SCStream) -> Error? {
        let errBox = ErrorBox()
        let sema = DispatchSemaphore(value: 0)
        stream.startCapture { error in
            errBox.set(error)
            sema.signal()
        }
        let waited = sema.wait(timeout: .now() + .seconds(10))
        if waited == .timedOut {
            return NSError(domain: "MeetMindHelper", code: -1, userInfo: [NSLocalizedDescriptionKey: "SCStream.startCapture timed out."])
        }
        return errBox.get()
    }

    private func stopStreamSync(_ stream: SCStream) {
        let sema = DispatchSemaphore(value: 0)
        stream.stopCapture { _ in
            sema.signal()
        }
        _ = sema.wait(timeout: .now() + .seconds(5))
    }

    private func updateFilterSync(stream: SCStream, filter: SCContentFilter) -> Error? {
        let errBox = ErrorBox()
        let sema = DispatchSemaphore(value: 0)
        stream.updateContentFilter(filter) { error in
            errBox.set(error)
            sema.signal()
        }
        let waited = sema.wait(timeout: .now() + .seconds(5))
        if waited == .timedOut {
            return NSError(domain: "MeetMindHelper", code: -2, userInfo: [NSLocalizedDescriptionKey: "SCStream.updateContentFilter timed out."])
        }
        return errBox.get()
    }

    private func isPermissionError(_ error: Error) -> Bool {
        let nsErr = error as NSError
        return nsErr.domain == SCStreamErrorDomain && nsErr.code == SCStreamError.userDeclined.rawValue
    }
}

private final class ShareableContentBox: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock()
    private var content: SCShareableContent?
    private var errorMessage: String?

    func set(content: SCShareableContent?, error: Error?) {
        lock.lock()
        self.content = content
        self.errorMessage = error?.localizedDescription
        lock.unlock()
    }

    func take() -> (content: SCShareableContent?, errorMessage: String?) {
        lock.lock()
        defer { lock.unlock() }
        return (content, errorMessage)
    }
}

private final class ErrorBox: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock()
    private var error: Error?

    func set(_ error: Error?) {
        lock.lock()
        self.error = error
        lock.unlock()
    }

    func get() -> Error? {
        lock.lock()
        defer { lock.unlock() }
        return error
    }
}
