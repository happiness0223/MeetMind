import Darwin
import Foundation
import os

/// Thread-safe streaming 16kHz mono 16-bit signed PCM (`pcm_s16le`) WAV writer.
/// Writes a 44-byte placeholder header on open, streams PCM samples on a dedicated serial I/O queue
/// (never performing blocking disk I/O inside `OSAllocatedUnfairLock`), tracks RMS dBFS,
/// firstFrameOffsetMs, and 30s drift checkpoints, then patches exact RIFF/data sizes + fsync on finalize.
public final class WavWriter: @unchecked Sendable {
    public typealias WriteErrorHandler = @Sendable (_ code: String, _ message: String) -> Void

    public static let sampleRate: Int = 16_000
    public static let channels: Int = 1
    public static let bitsPerSample: Int = 16
    public static let headerSize: Int = 44
    /// Cap queued-but-unflushed PCM bytes (~16 MB ≈ 8.5 minutes of 16kHz mono PCM)
    /// so an indefinitely stalled filesystem cannot cause unbounded memory growth.
    private static let maxPendingWriteBytes: Int = 16 * 1024 * 1024

    private struct State {
        var isFinalized: Bool = false
        var totalSamples: Int64 = 0
        var firstFrameOffsetMs: Int64?
        var firstFrameMonotonicNs: UInt64?
        var lastCheckpointMonotonicNs: UInt64 = 0
        var driftCheckpoints: [DriftCheckpoint] = []
        var latestRmsDb: Double = -60.0
        var lastSampleMonotonicNs: UInt64 = 0
        var reportedWriteError: Bool = false
        var pendingWriteBytes: Int = 0
    }

    public let fileURL: URL
    public let relPath: String
    private let t0MonotonicNs: UInt64
    private let onWriteError: WriteErrorHandler?
    private let lock: OSAllocatedUnfairLock<State>
    private let ioQueue: DispatchQueue
    /// Exclusively accessed on `ioQueue` after `init`.
    private var fd: Int32

    public init(
        fileURL: URL,
        relPath: String,
        t0MonotonicNs: UInt64,
        onWriteError: WriteErrorHandler? = nil
    ) throws {
        self.fileURL = fileURL
        self.relPath = relPath
        self.t0MonotonicNs = t0MonotonicNs
        self.onWriteError = onWriteError
        self.ioQueue = DispatchQueue(label: "com.meetmind.helper.wavwriter.\(relPath)", qos: .utility)

        let openedFd = open(fileURL.path, O_CREAT | O_TRUNC | O_RDWR | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        if openedFd < 0 {
            throw NSError(
                domain: NSPOSIXErrorDomain,
                code: Int(errno),
                userInfo: [NSLocalizedDescriptionKey: "Failed to open WAV file at \(fileURL.path): errno=\(errno)"]
            )
        }

        let header = Self.makeWavHeader(dataBytes: 0)
        let written = Self.writeAll(fd: openedFd, bytes: header)
        if written.bytesWritten != Self.headerSize {
            let err = written.errnoCode
            Darwin.close(openedFd)
            throw NSError(
                domain: NSPOSIXErrorDomain,
                code: Int(err),
                userInfo: [NSLocalizedDescriptionKey: "Failed to write WAV placeholder header at \(fileURL.path)"]
            )
        }

        self.fd = openedFd
        self.lock = OSAllocatedUnfairLock(initialState: State())
    }

    deinit {
        finalize()
    }

    /// Appends 16kHz mono Int16 PCM samples and updates RMS dBFS + 30s drift checkpoints.
    /// Non-blocking on real-time audio callbacks: disk writes run asynchronously on `ioQueue`.
    public func writeSamples(_ samples: [Int16], nowMonotonicNs: UInt64 = OutgoingEvent.monotonicNowNs()) {
        guard !samples.isEmpty else { return }
        let rmsDb = AudioResampler.computeRmsDb(samples: samples)
        let byteCount = samples.count * MemoryLayout<Int16>.size

        let gate: (accepted: Bool, overflowError: (code: String, message: String)?) = lock.withLock { state in
            guard !state.isFinalized else { return (false, nil) }
            state.latestRmsDb = rmsDb
            state.lastSampleMonotonicNs = nowMonotonicNs

            if state.pendingWriteBytes + byteCount > Self.maxPendingWriteBytes {
                if !state.reportedWriteError {
                    state.reportedWriteError = true
                    return (
                        false,
                        (
                            code: "DISK_FULL",
                            message: "Audio write buffer saturated while writing \(relPath); disk I/O may be stalled."
                        )
                    )
                }
                return (false, nil)
            }
            state.pendingWriteBytes += byteCount
            return (true, nil)
        }

        if let overflowError = gate.overflowError {
            onWriteError?(overflowError.code, overflowError.message)
        }
        guard gate.accepted else { return }

        ioQueue.async { [self] in
            defer {
                self.lock.withLock { state in
                    state.pendingWriteBytes = max(0, state.pendingWriteBytes - byteCount)
                }
            }

            let activeFd = self.fd
            guard activeFd >= 0 else { return }

            var writtenTotal = 0
            var writeErrno: Int32 = 0
            samples.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                while writtenTotal < byteCount {
                    let n = Darwin.write(activeFd, base.advanced(by: writtenTotal), byteCount - writtenTotal)
                    if n > 0 {
                        writtenTotal += n
                    } else if n < 0 && errno == EINTR {
                        continue
                    } else {
                        writeErrno = errno
                        break
                    }
                }
            }

            // Guard against odd-byte short writes shifting all subsequent Int16 PCM samples.
            if writtenTotal % MemoryLayout<Int16>.size != 0 {
                _ = lseek(activeFd, -1, SEEK_CUR)
                writtenTotal -= 1
            }

            let finalWrittenTotal = writtenTotal
            let finalWriteErrno = writeErrno
            let samplesWritten = Int64(finalWrittenTotal / MemoryLayout<Int16>.size)
            let pendingError: (code: String, message: String)? = self.lock.withLock { state in
                if samplesWritten > 0 {
                    if state.firstFrameOffsetMs == nil {
                        let offsetNs = nowMonotonicNs >= self.t0MonotonicNs ? (nowMonotonicNs - self.t0MonotonicNs) : 0
                        state.firstFrameOffsetMs = Int64(offsetNs / 1_000_000)
                        state.firstFrameMonotonicNs = nowMonotonicNs
                        state.lastCheckpointMonotonicNs = nowMonotonicNs
                    }
                    state.totalSamples += samplesWritten

                    // Sample drift checkpoint every 30 seconds.
                    if nowMonotonicNs >= state.lastCheckpointMonotonicNs,
                       (nowMonotonicNs - state.lastCheckpointMonotonicNs) >= 30_000_000_000
                    {
                        let elapsedMs = nowMonotonicNs >= self.t0MonotonicNs ? Int64((nowMonotonicNs - self.t0MonotonicNs) / 1_000_000) : 0
                        state.driftCheckpoints.append(
                            DriftCheckpoint(
                                monotonicNs: String(nowMonotonicNs),
                                sampleCount: state.totalSamples,
                                elapsedMs: elapsedMs
                            )
                        )
                        state.lastCheckpointMonotonicNs = nowMonotonicNs
                    }
                }

                if finalWrittenTotal < byteCount && !state.reportedWriteError {
                    state.reportedWriteError = true
                    let isDiskFull = finalWriteErrno == ENOSPC || finalWriteErrno == EDQUOT
                    return (
                        code: isDiskFull ? "DISK_FULL" : "DEVICE_ERROR",
                        message: "Failed to write audio data to \(self.relPath) (errno=\(finalWriteErrno))."
                    )
                }
                return nil
            }

            if let pendingError {
                self.onWriteError?(pendingError.code, pendingError.message)
            }
        }
    }

    /// Zero-fills silence (e.g. across a Bluetooth HFP/SCO mic route rebuild gap).
    public func writeSilence(sampleCount: Int, nowMonotonicNs: UInt64 = OutgoingEvent.monotonicNowNs()) {
        guard sampleCount > 0 else { return }
        // Cap single zero-fill burst to 10 seconds to prevent runaway allocations.
        let capped = min(sampleCount, Self.sampleRate * 10)
        let zeros = Array<Int16>(repeating: 0, count: capped)
        writeSamples(zeros, nowMonotonicNs: nowMonotonicNs)
    }

    /// Current RMS dBFS (decays back to -60.0 if no samples arrived in the last 1.5s).
    public func currentRmsDb(nowMonotonicNs: UInt64 = OutgoingEvent.monotonicNowNs()) -> Double {
        lock.withLock { state in
            if state.lastSampleMonotonicNs == 0 { return -60.0 }
            if nowMonotonicNs > state.lastSampleMonotonicNs &&
                (nowMonotonicNs - state.lastSampleMonotonicNs) > 1_500_000_000
            {
                return -60.0
            }
            return state.latestRmsDb
        }
    }

    /// Estimates clock drift in ms: expected audio sample duration minus elapsed monotonic time since first frame.
    public func currentDriftMs(nowMonotonicNs: UInt64 = OutgoingEvent.monotonicNowNs()) -> Double {
        lock.withLock { state in
            guard let firstNs = state.firstFrameMonotonicNs, state.totalSamples > 0 else {
                return 0.0
            }
            let elapsedMs = Double(nowMonotonicNs >= firstNs ? (nowMonotonicNs - firstNs) : 0) / 1_000_000.0
            let audioMs = Double(state.totalSamples) / (Double(Self.sampleRate) / 1000.0)
            return audioMs - elapsedMs
        }
    }

    public func lastSampleMonotonicNs() -> UInt64 {
        lock.withLock { $0.lastSampleMonotonicNs }
    }

    public func totalSamplesWritten() -> Int64 {
        lock.withLock { $0.totalSamples }
    }

    /// Drains all queued sample writes, patches the exact RIFF and data chunk sizes, fsyncs, and closes the fd. Idempotent.
    public func finalize() {
        let shouldFinalize: Bool = lock.withLock { state in
            guard !state.isFinalized else { return false }
            state.isFinalized = true
            return true
        }
        guard shouldFinalize else { return }

        let errorToReport: (code: String, message: String)? = ioQueue.sync {
            let activeFd = self.fd
            guard activeFd >= 0 else { return nil }

            let totalSamples = self.lock.withLock { $0.totalSamples }
            let dataBytes64 = totalSamples * Int64(MemoryLayout<Int16>.size)
            let clampedDataBytes = UInt32(min(dataBytes64, Int64(UInt32.max - 36)))
            let header = Self.makeWavHeader(dataBytes: clampedDataBytes)

            var pendingErr: (code: String, message: String)?
            if lseek(activeFd, 0, SEEK_SET) != 0 {
                let err = errno
                pendingErr = ("DEVICE_ERROR", "Failed to seek WAV header for \(self.relPath) (errno=\(err)).")
            } else {
                let headerRes = Self.writeAll(fd: activeFd, bytes: header)
                if headerRes.bytesWritten != Self.headerSize {
                    let isDiskFull = headerRes.errnoCode == ENOSPC || headerRes.errnoCode == EDQUOT
                    pendingErr = (
                        isDiskFull ? "DISK_FULL" : "DEVICE_ERROR",
                        "Failed to patch WAV header for \(self.relPath) (errno=\(headerRes.errnoCode))."
                    )
                }
            }

            if fsync(activeFd) != 0, pendingErr == nil {
                let err = errno
                let isDiskFull = err == ENOSPC || err == EDQUOT
                pendingErr = (
                    isDiskFull ? "DISK_FULL" : "DEVICE_ERROR",
                    "Failed to fsync WAV file \(self.relPath) (errno=\(err))."
                )
            }
            if Darwin.close(activeFd) != 0, pendingErr == nil {
                let err = errno
                pendingErr = ("DEVICE_ERROR", "Failed to close WAV file \(self.relPath) (errno=\(err)).")
            }
            self.fd = -1

            guard let err = pendingErr else { return nil }
            return self.lock.withLock { state in
                guard !state.reportedWriteError else { return nil }
                state.reportedWriteError = true
                return err
            }
        }

        if let errorToReport {
            onWriteError?(errorToReport.code, errorToReport.message)
        }
    }

    private static func writeAll(fd: Int32, bytes: [UInt8]) -> (bytesWritten: Int, errnoCode: Int32) {
        var total = 0
        var lastErrno: Int32 = 0
        bytes.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            while total < raw.count {
                let n = Darwin.write(fd, base.advanced(by: total), raw.count - total)
                if n > 0 {
                    total += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    lastErrno = errno
                    break
                }
            }
        }
        return (total, lastErrno)
    }

    public func makeTrackInfo() -> ManifestTrackInfo {
        lock.withLock { state in
            ManifestTrackInfo(
                relPath: relPath,
                firstFrameOffsetMs: state.firstFrameOffsetMs ?? 0,
                sampleRate: Self.sampleRate,
                channels: Self.channels,
                codec: "pcm_s16le",
                driftCheckpoints: state.driftCheckpoints
            )
        }
    }

    private static func makeWavHeader(dataBytes: UInt32) -> [UInt8] {
        let riffChunkSize = dataBytes &+ 36
        let byteRate = UInt32(sampleRate * channels * (bitsPerSample / 8))
        let blockAlign = UInt16(channels * (bitsPerSample / 8))

        var header = Data(capacity: 44)
        header.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        header.appendLE(riffChunkSize)
        header.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        header.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        header.appendLE(UInt32(16))                         // PCM subchunk size
        header.appendLE(UInt16(1))                          // AudioFormat = 1 (PCM)
        header.appendLE(UInt16(channels))                   // NumChannels = 1
        header.appendLE(UInt32(sampleRate))                 // SampleRate = 16000
        header.appendLE(byteRate)                           // ByteRate = 32000
        header.appendLE(blockAlign)                         // BlockAlign = 2
        header.appendLE(UInt16(bitsPerSample))              // BitsPerSample = 16
        header.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        header.appendLE(dataBytes)
        return [UInt8](header)
    }
}

private extension Data {
    mutating func appendLE(_ value: UInt16) {
        var le = value.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }

    mutating func appendLE(_ value: UInt32) {
        var le = value.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }
}
