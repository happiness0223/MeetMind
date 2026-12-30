import Darwin
import Foundation
import os

public let protocolVersion = 1

public struct CaptureTarget: Codable, Sendable {
    public let pids: [Int32]
    public let bundleIds: [String]
    public let windowId: UInt32?
    public let fallbackDisplay: Bool

    public init(
        pids: [Int32] = [],
        bundleIds: [String] = [],
        windowId: UInt32? = nil,
        fallbackDisplay: Bool = true
    ) {
        self.pids = pids
        self.bundleIds = bundleIds
        self.windowId = windowId
        self.fallbackDisplay = fallbackDisplay
    }
}

public struct VideoCaptureConfig: Codable, Sendable {
    public let width: Int
    public let height: Int
    public let fps: Int
    public let bitrateBps: Int
    public let fragmentIntervalSec: Int

    public static let `default` = VideoCaptureConfig(
        width: 1920,
        height: 1080,
        fps: 12,
        bitrateBps: 2_000_000,
        fragmentIntervalSec: 5
    )

    public init(
        width: Int = 1920,
        height: Int = 1080,
        fps: Int = 12,
        bitrateBps: Int = 2_000_000,
        fragmentIntervalSec: Int = 5
    ) {
        self.width = max(320, (width / 2) * 2)
        self.height = max(240, (height / 2) * 2)
        self.fps = min(30, max(1, fps))
        self.bitrateBps = min(10_000_000, max(300_000, bitrateBps))
        self.fragmentIntervalSec = min(60, max(1, fragmentIntervalSec))
    }
}

public struct IncomingCommand: Codable, Sendable {
    public let v: Int
    public let type: String
    public let ts: Int64
    public let reqId: String?
    public let meetingId: String?
    public let kind: String?
    public let mode: String?
    public let target: CaptureTarget?
    public let outputDir: String?
    public let videoConfig: VideoCaptureConfig?
    public let excludeOwnPid: Int32?
    public let allowGlobalAudioFallback: Bool?
    public let reason: String?
}

public struct HelperCapabilities: Codable, Sendable {
    public let processTapAudioOnly: Bool
    public let processLoopback: Bool
    public let borderlessWgc: Bool
}

public struct PermissionStatus: Codable, Sendable {
    public let microphone: String
    public let systemAudio: String
    public let screenRecording: String
    public let systemAudioVerifiedByCapture: Bool?
    public let platformNotes: [String]?
}

public struct LiveSourceItem: Codable, Sendable {
    public let pid: Int32
    public let ppid: Int32?
    public let bundleId: String?
    public let processName: String
    public let windowId: UInt32?
    public let title: String?
    public let width: Int?
    public let height: Int?
    public let visibleMainWindowCount: Int?
    public let largestWindowArea: Int?
    public let isCollapsedToolbar: Bool?
    public let isRunningInput: Bool
    public let isRunningOutput: Bool
}

public struct FinalizedFiles: Codable, Sendable {
    public let video: String?
    public let mic: String?
    public let sys: String?
}

public struct DriftCheckpoint: Codable, Sendable {
    public let monotonicNs: String
    public let sampleCount: Int64
    public let elapsedMs: Int64
}

public struct ManifestTrackInfo: Codable, Sendable {
    public let relPath: String
    public let firstFrameOffsetMs: Int64
    public let sampleRate: Int?
    public let channels: Int?
    public let codec: String
    public let driftCheckpoints: [DriftCheckpoint]
}

public struct OutputDeviceInfo: Codable, Sendable {
    public let name: String
    public let transportType: String
}

public struct ManifestTracks: Codable, Sendable {
    public let video: ManifestTrackInfo?
    public let mic: ManifestTrackInfo?
    public let sys: ManifestTrackInfo?
}

public struct RecordingManifest: Codable, Sendable {
    public let schemaVersion: Int
    public let meetingId: String?
    public let t0MonotonicNs: String
    public let startedAtUnixMs: Int64
    public let endedAtUnixMs: Int64?
    public let captureMode: String
    public let outputDevice: OutputDeviceInfo
    public let tracks: ManifestTracks
    public let warnings: [String]
}

public struct SessionLockFile: Codable, Sendable {
    public let schemaVersion: Int
    public let meetingId: String
    public let helperPid: Int32
    public let startedAtUnixMs: Int64
    public let outputDir: String
    public let captureMode: String
    public let micRelPath: String?
    public let sysRelPath: String?
    public let videoRelPath: String?
    public let manifestRelPath: String
}

public struct OutgoingEvent: Encodable, Sendable {
    public let v: Int = protocolVersion
    public let type: String
    public let ts: Int64
    public let reqId: String?
    public let platform: String?
    public let osVersion: String?
    public let capabilities: HelperCapabilities?
    public let permissions: PermissionStatus?
    public let status: String?
    public let prompted: Bool?
    public let needsSystemSettings: Bool?
    public let detail: String?
    public let osStatus: Int32?
    public let sources: [LiveSourceItem]?
    public let durationMs: Int64?
    public let videoFrames: Int64?
    public let droppedFrames: Int64?
    public let micRmsDb: Double?
    public let sysRmsDb: Double?
    public let micDriftMs: Double?
    public let diskFreeMb: Int64?
    public let currentSource: String?
    public let reason: String?
    public let code: String?
    public let message: String?
    public let recoverable: Bool?
    public let files: FinalizedFiles?
    public let manifestPath: String?
    public let warnings: [String]?

    public static func unixNowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    public static func monotonicNowNs() -> UInt64 {
        clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    }

    public static func ready(osVersion: String, processTapSupported: Bool, reqId: String? = nil) -> OutgoingEvent {
        OutgoingEvent(
            type: "ready",
            ts: unixNowMs(),
            reqId: reqId,
            platform: "macos",
            osVersion: osVersion,
            capabilities: HelperCapabilities(
                processTapAudioOnly: processTapSupported,
                processLoopback: false,
                borderlessWgc: false
            ),
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: nil,
            message: nil,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func permissions(
        _ permissions: PermissionStatus,
        reqId: String?,
        status: String? = nil,
        prompted: Bool? = nil,
        needsSystemSettings: Bool? = nil,
        detail: String? = nil,
        osStatus: Int32? = nil
    ) -> OutgoingEvent {
        OutgoingEvent(
            type: "permissions",
            ts: unixNowMs(),
            reqId: reqId,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: permissions,
            status: status,
            prompted: prompted,
            needsSystemSettings: needsSystemSettings,
            detail: detail,
            osStatus: osStatus,
            sources: nil,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: nil,
            message: nil,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func sources(_ items: [LiveSourceItem], reqId: String?) -> OutgoingEvent {
        OutgoingEvent(
            type: "sources",
            ts: unixNowMs(),
            reqId: reqId,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: items,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: nil,
            message: nil,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func heartbeat(
        durationMs: Int64,
        videoFrames: Int64,
        droppedFrames: Int64,
        micRmsDb: Double,
        sysRmsDb: Double,
        micDriftMs: Double,
        diskFreeMb: Int64,
        currentSource: String
    ) -> OutgoingEvent {
        let safeMicDb = micRmsDb.isFinite ? max(-60.0, min(0.0, (micRmsDb * 10.0).rounded() / 10.0)) : -60.0
        let safeSysDb = sysRmsDb.isFinite ? max(-60.0, min(0.0, (sysRmsDb * 10.0).rounded() / 10.0)) : -60.0
        let safeDrift = micDriftMs.isFinite ? (micDriftMs * 10.0).rounded() / 10.0 : 0.0
        return OutgoingEvent(
            type: "heartbeat",
            ts: unixNowMs(),
            reqId: nil,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: max(0, durationMs),
            videoFrames: max(0, videoFrames),
            droppedFrames: max(0, droppedFrames),
            micRmsDb: safeMicDb,
            sysRmsDb: safeSysDb,
            micDriftMs: safeDrift,
            diskFreeMb: max(0, diskFreeMb),
            currentSource: currentSource,
            reason: nil,
            code: nil,
            message: nil,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func targetChanged(currentSource: String, reason: String, reqId: String? = nil) -> OutgoingEvent {
        OutgoingEvent(
            type: "target_changed",
            ts: unixNowMs(),
            reqId: reqId,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: currentSource,
            reason: reason,
            code: nil,
            message: nil,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func warning(code: String, message: String) -> OutgoingEvent {
        OutgoingEvent(
            type: "warning",
            ts: unixNowMs(),
            reqId: nil,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: code,
            message: message,
            recoverable: nil,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func error(code: String, message: String, recoverable: Bool, reqId: String?) -> OutgoingEvent {
        OutgoingEvent(
            type: "error",
            ts: unixNowMs(),
            reqId: reqId,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: nil,
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: code,
            message: message,
            recoverable: recoverable,
            files: nil,
            manifestPath: nil,
            warnings: nil
        )
    }

    public static func finalized(
        files: FinalizedFiles,
        manifestPath: String,
        durationMs: Int64,
        warnings: [String],
        reqId: String?
    ) -> OutgoingEvent {
        OutgoingEvent(
            type: "finalized",
            ts: unixNowMs(),
            reqId: reqId,
            platform: nil,
            osVersion: nil,
            capabilities: nil,
            permissions: nil,
            status: nil,
            prompted: nil,
            needsSystemSettings: nil,
            detail: nil,
            osStatus: nil,
            sources: nil,
            durationMs: max(0, durationMs),
            videoFrames: nil,
            droppedFrames: nil,
            micRmsDb: nil,
            sysRmsDb: nil,
            micDriftMs: nil,
            diskFreeMb: nil,
            currentSource: nil,
            reason: nil,
            code: nil,
            message: nil,
            recoverable: nil,
            files: files,
            manifestPath: manifestPath,
            warnings: warnings
        )
    }
}

/// Thread-safe, strictly unbuffered JSON-Lines stdout writer (#7 protocol requirement).
/// Diagnostic logs MUST go to stderr exclusively.
public final class ProtocolIO: @unchecked Sendable {
    private let writeLock = OSAllocatedUnfairLock()
    private let encoder = JSONEncoder()

    public init() {
        // Avoid block-buffering stdout when connected to Electron pipes.
        setvbuf(stdout, nil, _IONBF, 0)
    }

    public func emit(_ event: OutgoingEvent) {
        writeLock.withLock {
            do {
                var data = try encoder.encode(event)
                data.append(0x0A) // '\n'
                writeAllIgnoreBrokenPipe(fd: STDOUT_FILENO, data: data)
            } catch {
                logErrorUnsafe("Failed to encode OutgoingEvent(\(event.type)): \(error)")
            }
        }
    }

    public func logError(_ message: String) {
        writeLock.withLock {
            logErrorUnsafe(message)
        }
    }

    private func logErrorUnsafe(_ message: String) {
        let line = "[MeetMindHelper] \(message)\n"
        if let data = line.data(using: .utf8) {
            writeAllIgnoreBrokenPipe(fd: STDERR_FILENO, data: data)
        }
    }

    /// Writes directly via `Darwin.write` to avoid ObjC `NSFileHandleOperationException` on EPIPE.
    private func writeAllIgnoreBrokenPipe(fd: Int32, data: Data) {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
                if n > 0 {
                    offset += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    break
                }
            }
        }
    }
}
