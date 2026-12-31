import Darwin
import Foundation
import os

/// Coordinates active capture sessions on a serial DispatchQueue + OSAllocatedUnfairLock.
/// Owns session.lock.json, recording_manifest.json, 2s heartbeats, WAV writers, MicCapture,
/// ProcessTapCapture (audio_only), and ScreenCaptureEngine (video_audio).
public final class CaptureSessionController: @unchecked Sendable {
    private let captureQueue = DispatchQueue(label: "com.meetmind.helper.capture.controller", qos: .userInitiated)
    private let io: ProtocolIO

    private final class ActiveSession {
        let meetingId: String
        let outputDir: URL
        let t0MonotonicNs: UInt64
        let startedAtUnixMs: Int64
        let outputDevice: OutputDeviceInfo
        var captureMode: String // normalized: "video_audio" | "audio_only"
        var target: CaptureTarget
        var excludeOwnPid: Int32?
        var allowGlobalAudioFallback: Bool
        var currentSource: String

        var micWavWriter: WavWriter?
        var sysWavWriter: WavWriter?
        var micCapture: MicCapture?
        var screenEngine: ScreenCaptureEngine?
        var processTapHolder: AnyObject? // ProcessTapCapture (macOS 14.2+)
        var finalizedVideoTrack: ManifestTrackInfo?
        var heartbeatTimer: DispatchSourceTimer?

        var warnings: [String] = []
        var warningSet: Set<String> = []

        init(
            meetingId: String,
            outputDir: URL,
            t0MonotonicNs: UInt64,
            startedAtUnixMs: Int64,
            outputDevice: OutputDeviceInfo,
            captureMode: String,
            target: CaptureTarget,
            excludeOwnPid: Int32?,
            allowGlobalAudioFallback: Bool,
            currentSource: String
        ) {
            self.meetingId = meetingId
            self.outputDir = outputDir
            self.t0MonotonicNs = t0MonotonicNs
            self.startedAtUnixMs = startedAtUnixMs
            self.outputDevice = outputDevice
            self.captureMode = captureMode
            self.target = target
            self.excludeOwnPid = excludeOwnPid
            self.allowGlobalAudioFallback = allowGlobalAudioFallback
            self.currentSource = currentSource
        }

        func recordWarning(_ code: String) {
            if !warningSet.contains(code) {
                warningSet.insert(code)
                warnings.append(code)
            }
        }
    }

    private var activeSession: ActiveSession?

    public init(io: ProtocolIO) {
        self.io = io
    }

    public static func supportsCoreAudioProcessTap() -> Bool {
        ProcessProbe.supportsCoreAudioProcessTap()
    }

    public func checkPermissions() -> PermissionStatus {
        ProcessProbe.checkPermissions()
    }

    // MARK: - Commands

    public func startCapture(command: IncomingCommand) {
        captureQueue.sync {
            startCaptureLocked(command: command)
        }
    }

    private func startCaptureLocked(command: IncomingCommand) {
        if activeSession != nil {
            io.emit(.error(
                code: "INTERNAL_ERROR",
                message: "A capture session is already active.",
                recoverable: true,
                reqId: command.reqId
            ))
            return
        }

        guard let rawDir = command.outputDir?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawDir.isEmpty
        else {
            io.emit(.error(
                code: "INVALID_COMMAND",
                message: "start_capture requires a non-empty outputDir.",
                recoverable: true,
                reqId: command.reqId
            ))
            return
        }

        let normalizedMode: String
        switch command.mode ?? "video_audio" {
        case "video_audio", "screen_and_audio":
            normalizedMode = "video_audio"
        case "audio_only":
            normalizedMode = "audio_only"
        default:
            io.emit(.error(
                code: "INVALID_COMMAND",
                message: "Unsupported capture mode: \(command.mode ?? "")",
                recoverable: true,
                reqId: command.reqId
            ))
            return
        }

        let outputURL = URL(fileURLWithPath: rawDir, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: outputURL, withIntermediateDirectories: true)
        } catch {
            io.emit(.error(
                code: "INTERNAL_ERROR",
                message: "Failed to create outputDir: \(error.localizedDescription)",
                recoverable: false,
                reqId: command.reqId
            ))
            return
        }

        let meetingId: String
        if let explicit = command.meetingId?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            meetingId = explicit
        } else {
            meetingId = outputURL.lastPathComponent.isEmpty ? "meeting-\(OutgoingEvent.unixNowMs())" : outputURL.lastPathComponent
        }

        let t0Ns = OutgoingEvent.monotonicNowNs()
        let startedAtUnixMs = OutgoingEvent.unixNowMs()
        let outputDevice = ProcessProbe.queryDefaultOutputDevice()
        let target = command.target ?? CaptureTarget()
        let videoConfig = command.videoConfig ?? .default
        let allowGlobalFallback = command.allowGlobalAudioFallback ?? true

        let session = ActiveSession(
            meetingId: meetingId,
            outputDir: outputURL,
            t0MonotonicNs: t0Ns,
            startedAtUnixMs: startedAtUnixMs,
            outputDevice: outputDevice,
            captureMode: normalizedMode,
            target: target,
            excludeOwnPid: command.excludeOwnPid,
            allowGlobalAudioFallback: allowGlobalFallback,
            currentSource: normalizedMode == "audio_only" ? "audio_only" : "video_audio"
        )

        let startupErrorTracker = StartupErrorTracker()
        let emitWarning: @Sendable (String, String) -> Void = { [weak self] code, message in
            guard let self else { return }
            self.captureQueue.async {
                self.activeSession?.recordWarning(code)
            }
            self.io.emit(.warning(code: code, message: message))
        }

        let emitError: @Sendable (String, String, Bool) -> Void = { [weak self] code, message, recoverable in
            guard let self else { return }
            startupErrorTracker.record(code: code, message: message)
            self.captureQueue.async {
                self.activeSession?.recordWarning(code)
            }
            self.io.emit(.error(code: code, message: message, recoverable: recoverable, reqId: nil))
        }

        let onWavWriteError: WavWriter.WriteErrorHandler = { [weak self] code, message in
            guard let self else { return }
            self.captureQueue.async {
                self.activeSession?.recordWarning(code)
            }
            self.io.emit(.error(code: code, message: message, recoverable: false, reqId: nil))
        }

        // Open WAV writers up front so tracks share t0MonotonicNs.
        do {
            session.micWavWriter = try WavWriter(
                fileURL: outputURL.appendingPathComponent("mic.wav"),
                relPath: "mic.wav",
                t0MonotonicNs: t0Ns,
                onWriteError: onWavWriteError
            )
            session.sysWavWriter = try WavWriter(
                fileURL: outputURL.appendingPathComponent("sys.wav"),
                relPath: "sys.wav",
                t0MonotonicNs: t0Ns,
                onWriteError: onWavWriteError
            )
        } catch {
            session.micWavWriter?.finalize()
            session.sysWavWriter?.finalize()
            io.emit(.error(
                code: "INTERNAL_ERROR",
                message: "Failed to initialize WAV writers: \(error.localizedDescription)",
                recoverable: false,
                reqId: command.reqId
            ))
            return
        }

        // Write crash-recovery session.lock.json before launching capture hardware.
        writeSessionLock(session: session)
        self.activeSession = session

        let sessionMeetingId = session.meetingId
        let onScreenStreamTerminated: ScreenCaptureEngine.StreamTerminatedHandler = { [weak self] code, message in
            guard let self else { return }
            self.captureQueue.async {
                guard let current = self.activeSession, current.meetingId == sessionMeetingId, let deadEngine = current.screenEngine else {
                    return
                }
                self.io.logError("ScreenCaptureEngine terminated (\(code)); gracefully degrading session to audio_only.")
                current.recordWarning(code)
                current.micCapture?.setSamplesHandler(nil)
                current.finalizedVideoTrack = deadEngine.stop()
                current.screenEngine = nil
                current.captureMode = "audio_only"

                let allowTap = code != "PERMISSION_DENIED_SCREEN" || ProcessProbe.checkPermissions().systemAudio == "granted"
                let tapStarted = allowTap
                    ? self.startProcessTapLocked(
                        session: current,
                        onWarning: emitWarning,
                        onError: emitError
                    )
                    : false
                if !tapStarted {
                    current.currentSource = "mic_only"
                }
                self.writeSessionLock(session: current)
                let warningCode: String
                let warningMessage: String
                if code == "PERMISSION_DENIED_SCREEN" {
                    current.recordWarning("screen_permission_fallback_audio_only")
                    warningCode = "screen_permission_fallback_audio_only"
                    warningMessage = tapStarted
                        ? "屏幕录制权限被拒绝（\(message)），已自动降级为仅音频（系统音频 + 麦克风）继续录制以免漏录。如需画面，请在「设置 → 通用与权限」重新授权并重启 MeetMind。"
                        : "屏幕录制权限被拒绝（\(message)），已自动降级为仅麦克风继续录制以免漏录。如需画面，请在「设置 → 通用与权限」重新授权并重启 MeetMind。"
                } else {
                    warningCode = code
                    warningMessage = tapStarted
                        ? "Screen capture stopped (\(message)); downgraded to audio-only capture."
                        : "Screen capture stopped (\(message)); continuing with microphone only."
                }
                self.io.emit(.warning(
                    code: warningCode,
                    message: warningMessage
                ))
                self.io.emit(.targetChanged(
                    currentSource: current.currentSource,
                    reason: tapStarted ? "degraded_to_audio_only" : "degraded_to_mic_only",
                    reqId: nil
                ))
            }
        }

        // Start system audio / video capture depending on mode.
        var screenEngineForMicMix: ScreenCaptureEngine?
        var abortDueToScreenPermission = false
        var shouldStartMic = true
        var pendingFallbackWarning: (code: String, message: String)?
        var pendingFallbackTargetChange: (source: String, reason: String)?
        if normalizedMode == "video_audio" {
            let screenStartupCompleted = OSAllocatedUnfairLock(initialState: false)
            let screenStartError: @Sendable (String, String, Bool) -> Void = { [weak self] code, message, recoverable in
                guard let self else { return }
                let started = screenStartupCompleted.withLock { $0 }
                if started {
                    emitError(code, message, recoverable)
                    return
                }
                startupErrorTracker.record(code: code, message: message)
                self.captureQueue.async {
                    self.activeSession?.recordWarning(code)
                }
            }
            let engine = ScreenCaptureEngine(io: io)
            if let sysWriter = session.sysWavWriter,
               let startResult = engine.start(
                   outputVideoURL: outputURL.appendingPathComponent("video.mp4"),
                   target: target,
                   videoConfig: videoConfig,
                   excludeOwnPid: command.excludeOwnPid,
                   t0MonotonicNs: t0Ns,
                   sysWavWriter: sysWriter,
                   onWarning: emitWarning,
                   onError: screenStartError,
                   onStreamTerminated: onScreenStreamTerminated
               )
            {
                screenStartupCompleted.withLock { $0 = true }
                session.screenEngine = engine
                session.currentSource = startResult.currentSource
                screenEngineForMicMix = engine
            } else {
                let primaryErr = startupErrorTracker.primary(defaultCode: "", defaultMessage: "")
                if primaryErr.code == "PERMISSION_DENIED_SCREEN" {
                    let perms = ProcessProbe.checkPermissions()
                    let canStartSystemAudio = perms.systemAudio == "granted"
                    let canStartMic = perms.microphone == "granted"
                    if canStartSystemAudio || canStartMic {
                        io.logError("ScreenCaptureEngine denied screen permission; degrading to audio-only without cascading TCC prompts (systemAudio=\(perms.systemAudio), mic=\(perms.microphone)).")
                        session.captureMode = "audio_only"
                        session.recordWarning("PERMISSION_DENIED_SCREEN")
                        session.recordWarning("screen_permission_fallback_audio_only")
                        shouldStartMic = canStartMic

                        var tapStarted = false
                        if canStartSystemAudio {
                            tapStarted = startProcessTapLocked(
                                session: session,
                                onWarning: emitWarning,
                                onError: emitError
                            )
                        }
                        if !tapStarted {
                            if let sysWriter = session.sysWavWriter {
                                sysWriter.finalize()
                                try? FileManager.default.removeItem(at: sysWriter.fileURL)
                                session.sysWavWriter = nil
                            }
                            session.currentSource = "mic_only"
                        }
                        writeSessionLock(session: session)
                        let fallbackLabel = tapStarted ? "仅音频（系统音频 + 麦克风）" : (canStartMic ? "仅麦克风" : "仅音频")
                        pendingFallbackWarning = (
                            code: "screen_permission_fallback_audio_only",
                            message: "屏幕录制权限被拒绝（\(primaryErr.message)），已自动降级为\(fallbackLabel)继续录制以免漏录。如需画面，请在「设置 → 通用与权限」重新授权并重启 MeetMind。"
                        )
                        pendingFallbackTargetChange = (
                            source: session.currentSource,
                            reason: tapStarted ? "fallback_to_audio_only" : "fallback_to_mic_only"
                        )
                    } else {
                        io.logError("ScreenCaptureEngine denied screen permission; aborting without cascading into Process Tap / Mic TCC prompts.")
                        abortDueToScreenPermission = true
                    }
                } else {
                    io.logError("ScreenCaptureEngine unavailable; attempting CoreAudio Process Tap fallback for system audio.")
                    session.captureMode = "audio_only"
                    let tapStarted = startProcessTapLocked(
                        session: session,
                        onWarning: emitWarning,
                        onError: emitError
                    )
                    if !tapStarted {
                        if let sysWriter = session.sysWavWriter {
                            sysWriter.finalize()
                            try? FileManager.default.removeItem(at: sysWriter.fileURL)
                            session.sysWavWriter = nil
                        }
                        session.currentSource = "mic_only"
                    }
                    writeSessionLock(session: session)
                    io.emit(.targetChanged(
                        currentSource: session.currentSource,
                        reason: tapStarted ? "fallback_to_audio_only" : "fallback_to_mic_only",
                        reqId: nil
                    ))
                }
            }
        } else {
            startProcessTapLocked(
                session: session,
                onWarning: emitWarning,
                onError: emitError
            )
        }

        // Start local microphone capture (VPIO disabled) unless aborted or mic permission is not granted during screen fallback.
        if !abortDueToScreenPermission && shouldStartMic, let micWriter = session.micWavWriter {
            let mic = MicCapture(io: io)
            let onMicSamples: MicCapture.SamplesHandler?
            if let mixer = screenEngineForMicMix?.audioMixer {
                onMicSamples = { [weak mixer] samples in
                    mixer?.pushMic(samples)
                }
            } else {
                onMicSamples = nil
            }
            let started = mic.start(
                wavWriter: micWriter,
                onSamples: onMicSamples,
                onWarning: emitWarning,
                onError: emitError
            )
            if started {
                session.micCapture = mic
            } else {
                // Close unused mic.wav cleanly so we don't hold open an idle FD.
                micWriter.finalize()
                try? FileManager.default.removeItem(at: micWriter.fileURL)
                session.micWavWriter = nil
                writeSessionLock(session: session)
            }
        } else if !abortDueToScreenPermission && !shouldStartMic, let micWriter = session.micWavWriter {
            micWriter.finalize()
            try? FileManager.default.removeItem(at: micWriter.fileURL)
            session.micWavWriter = nil
            writeSessionLock(session: session)
        }

        // Fail-fast if ZERO capture tracks started (avoid fake-recording empty air with heartbeat timer).
        let hasActiveTrack = !abortDueToScreenPermission && (session.screenEngine != nil || session.processTapHolder != nil || session.micCapture != nil)
        if !hasActiveTrack {
            io.logError("Zero capture tracks started (meetingId=\(meetingId), mode=\(normalizedMode)); aborting session fail-fast.")
            self.activeSession = nil
            if let micWriter = session.micWavWriter {
                micWriter.finalize()
                try? FileManager.default.removeItem(at: micWriter.fileURL)
                session.micWavWriter = nil
            }
            if let sysWriter = session.sysWavWriter {
                sysWriter.finalize()
                try? FileManager.default.removeItem(at: sysWriter.fileURL)
                session.sysWavWriter = nil
            }
            let lockURL = session.outputDir.appendingPathComponent("session.lock.json")
            try? FileManager.default.removeItem(at: lockURL)

            let defaultCode = normalizedMode == "audio_only" ? "PERMISSION_DENIED_AUDIO" : "PERMISSION_DENIED_SCREEN"
            let primary = startupErrorTracker.primary(
                defaultCode: defaultCode,
                defaultMessage: "Unable to start any capture track. Please check macOS permissions in System Settings."
            )
            io.emit(.error(
                code: primary.code,
                message: primary.message,
                recoverable: false,
                reqId: command.reqId
            ))
            return
        }

        if pendingFallbackWarning != nil || pendingFallbackTargetChange != nil {
            writeSessionLock(session: session)
        }
        if let warning = pendingFallbackWarning {
            io.emit(.warning(code: warning.code, message: warning.message))
        }
        if let targetChange = pendingFallbackTargetChange {
            io.emit(.targetChanged(
                currentSource: targetChange.source,
                reason: targetChange.reason,
                reqId: nil
            ))
        }

        startHeartbeatTimerLocked(session: session)
        io.logError("Capture session started (meetingId=\(meetingId), mode=\(normalizedMode), device=\(outputDevice.name) [\(outputDevice.transportType)]).")
    }

    public func switchTarget(command: IncomingCommand) {
        captureQueue.sync {
            guard let session = activeSession else {
                io.emit(.error(
                    code: "INVALID_COMMAND",
                    message: "No active capture session for switch_target.",
                    recoverable: true,
                    reqId: command.reqId
                ))
                return
            }

            let newTarget = command.target ?? CaptureTarget()

            if session.captureMode == "video_audio" {
                // Preserve known meeting PIDs/bundleIds when forcing fullscreen video fallback
                // (empty pids + bundleIds) so a later switch_mode("audio_only") still targets the meeting.
                if newTarget.pids.isEmpty && newTarget.bundleIds.isEmpty {
                    session.target = CaptureTarget(
                        pids: session.target.pids,
                        bundleIds: session.target.bundleIds,
                        windowId: newTarget.windowId,
                        fallbackDisplay: newTarget.fallbackDisplay
                    )
                } else {
                    session.target = newTarget
                }

                guard let engine = session.screenEngine else {
                    io.emit(.error(
                        code: "DEVICE_ERROR",
                        message: "ScreenCaptureEngine is not active for switch_target.",
                        recoverable: true,
                        reqId: command.reqId
                    ))
                    return
                }
                if let result = engine.switchTarget(target: newTarget, excludeOwnPid: session.excludeOwnPid) {
                    session.currentSource = result.currentSource
                    io.emit(.targetChanged(
                        currentSource: result.currentSource,
                        reason: result.reason,
                        reqId: command.reqId
                    ))
                } else {
                    io.emit(.error(
                        code: "DEVICE_ERROR",
                        message: "Failed to switch ScreenCaptureKit target filter.",
                        recoverable: true,
                        reqId: command.reqId
                    ))
                }
                return
            }

            session.target = newTarget

            if session.captureMode == "audio_only" {
                stopProcessTapLocked(session: session)
                let emitWarning: @Sendable (String, String) -> Void = { [weak self] code, message in
                    guard let self else { return }
                    self.captureQueue.async { self.activeSession?.recordWarning(code) }
                    self.io.emit(.warning(code: code, message: message))
                }
                let emitError: @Sendable (String, String, Bool) -> Void = { [weak self] code, message, recoverable in
                    guard let self else { return }
                    self.captureQueue.async { self.activeSession?.recordWarning(code) }
                    self.io.emit(.error(code: code, message: message, recoverable: recoverable, reqId: nil))
                }
                let tapStarted = startProcessTapLocked(session: session, onWarning: emitWarning, onError: emitError)
                if tapStarted {
                    io.emit(.targetChanged(
                        currentSource: session.currentSource,
                        reason: "audio_target_updated",
                        reqId: command.reqId
                    ))
                } else {
                    session.currentSource = "mic_only"
                    io.emit(.error(
                        code: "DEVICE_ERROR",
                        message: "Failed to restart CoreAudio Process Tap for updated target.",
                        recoverable: true,
                        reqId: command.reqId
                    ))
                }
            }
        }
    }

    public func switchMode(command: IncomingCommand) {
        captureQueue.sync {
            guard let session = activeSession else {
                io.emit(.error(
                    code: "INVALID_COMMAND",
                    message: "No active capture session for switch_mode.",
                    recoverable: true,
                    reqId: command.reqId
                ))
                return
            }

            let requestedMode = command.mode ?? "audio_only"
            guard requestedMode == "audio_only" else {
                io.emit(.error(
                    code: "INVALID_COMMAND",
                    message: "switch_mode currently supports transitioning to audio_only.",
                    recoverable: true,
                    reqId: command.reqId
                ))
                return
            }

            if session.captureMode == "audio_only" {
                io.emit(.targetChanged(
                    currentSource: session.currentSource,
                    reason: "already_audio_only",
                    reqId: command.reqId
                ))
                return
            }

            io.logError("Switching active session from video_audio -> audio_only.")

            // 1. Detach mic -> video mixer consumer, stop SCStream, and cleanly finalize video.mp4.
            session.micCapture?.setSamplesHandler(nil)
            if let engine = session.screenEngine {
                session.finalizedVideoTrack = engine.stop()
                session.screenEngine = nil
            }

            // 2. Keep mic.wav & sys.wav continuous; switch sys.wav source to CoreAudio Process Tap.
            session.captureMode = "audio_only"
            session.currentSource = "audio_only"

            let emitWarning: @Sendable (String, String) -> Void = { [weak self] code, message in
                guard let self else { return }
                self.captureQueue.async { self.activeSession?.recordWarning(code) }
                self.io.emit(.warning(code: code, message: message))
            }
            let emitError: @Sendable (String, String, Bool) -> Void = { [weak self] code, message, recoverable in
                guard let self else { return }
                self.captureQueue.async { self.activeSession?.recordWarning(code) }
                self.io.emit(.error(code: code, message: message, recoverable: recoverable, reqId: nil))
            }

            let tapStarted = startProcessTapLocked(session: session, onWarning: emitWarning, onError: emitError)
            if !tapStarted {
                session.currentSource = "mic_only"
                writeSessionLock(session: session)
                io.emit(.error(
                    code: "DEVICE_ERROR",
                    message: "Switched away from video capture, but CoreAudio Process Tap failed to start; continuing microphone only.",
                    recoverable: true,
                    reqId: command.reqId
                ))
                io.emit(.targetChanged(
                    currentSource: "mic_only",
                    reason: "switched_to_mic_only_tap_failed",
                    reqId: command.reqId
                ))
                return
            }
            writeSessionLock(session: session)

            io.emit(.targetChanged(
                currentSource: session.currentSource,
                reason: "switched_to_audio_only",
                reqId: command.reqId
            ))
        }
    }

    public func finalizeIfActive(reqId: String?, reason: String, emitIfIdle: Bool) {
        captureQueue.sync {
            guard let session = activeSession else {
                if emitIfIdle {
                    io.emit(.finalized(
                        files: FinalizedFiles(video: nil, mic: nil, sys: nil),
                        manifestPath: "",
                        durationMs: 0,
                        warnings: [],
                        reqId: reqId
                    ))
                }
                return
            }

            activeSession = nil
            session.heartbeatTimer?.cancel()
            session.heartbeatTimer = nil

            io.logError("Finalizing session (meetingId=\(session.meetingId), reason=\(reason)).")

            // 1. Stop all capture hardware cleanly before closing writers.
            session.micCapture?.stop()
            session.micCapture = nil

            stopProcessTapLocked(session: session)

            var videoTrackInfo = session.finalizedVideoTrack
            if let engine = session.screenEngine {
                videoTrackInfo = engine.stop() ?? videoTrackInfo
                session.screenEngine = nil
            }

            // 2. Finalize WAV headers (seek + patch RIFF/data sizes + fsync + close).
            // Require strictly > 0 PCM samples (> 44-byte header) so failed/empty tracks
            // are removed instead of advertised as recorded tracks.
            var micTrackInfo: ManifestTrackInfo?
            if let micWriter = session.micWavWriter {
                micWriter.finalize()
                if micWriter.totalSamplesWritten() > 0 &&
                    fileExistsNonEmpty(micWriter.fileURL, minBytes: Int64(WavWriter.headerSize) + 1)
                {
                    micTrackInfo = micWriter.makeTrackInfo()
                } else {
                    try? FileManager.default.removeItem(at: micWriter.fileURL)
                }
                session.micWavWriter = nil
            }

            var sysTrackInfo: ManifestTrackInfo?
            if let sysWriter = session.sysWavWriter {
                sysWriter.finalize()
                if sysWriter.totalSamplesWritten() > 0 &&
                    fileExistsNonEmpty(sysWriter.fileURL, minBytes: Int64(WavWriter.headerSize) + 1)
                {
                    sysTrackInfo = sysWriter.makeTrackInfo()
                } else {
                    try? FileManager.default.removeItem(at: sysWriter.fileURL)
                }
                session.sysWavWriter = nil
            }

            let nowNs = OutgoingEvent.monotonicNowNs()
            let endedAtUnixMs = OutgoingEvent.unixNowMs()
            let durationMs = nowNs >= session.t0MonotonicNs
                ? Int64((nowNs - session.t0MonotonicNs) / 1_000_000)
                : max(0, endedAtUnixMs - session.startedAtUnixMs)

            // 3. Write recording_manifest.json atomically.
            let manifestURL = session.outputDir.appendingPathComponent("recording_manifest.json")
            let manifest = RecordingManifest(
                schemaVersion: 1,
                meetingId: session.meetingId,
                t0MonotonicNs: String(session.t0MonotonicNs),
                startedAtUnixMs: session.startedAtUnixMs,
                endedAtUnixMs: endedAtUnixMs,
                captureMode: session.captureMode,
                outputDevice: session.outputDevice,
                tracks: ManifestTracks(
                    video: videoTrackInfo,
                    mic: micTrackInfo,
                    sys: sysTrackInfo
                ),
                warnings: session.warnings
            )

            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            do {
                let data = try encoder.encode(manifest)
                try data.write(to: manifestURL, options: .atomic)
            } catch {
                io.logError("Failed to write recording_manifest.json: \(error)")
            }

            // 4. Delete session.lock.json.
            let lockURL = session.outputDir.appendingPathComponent("session.lock.json")
            try? FileManager.default.removeItem(at: lockURL)

            // 5. Emit finalized event with relative track filenames and manifest path.
            let files = FinalizedFiles(
                video: videoTrackInfo?.relPath,
                mic: micTrackInfo?.relPath,
                sys: sysTrackInfo?.relPath
            )

            io.emit(.finalized(
                files: files,
                manifestPath: manifestURL.path,
                durationMs: durationMs,
                warnings: session.warnings,
                reqId: reqId
            ))

            io.logError("Session finalized cleanly (durationMs=\(durationMs), video=\(files.video ?? "none"), mic=\(files.mic ?? "none"), sys=\(files.sys ?? "none")).")
        }
    }

    // MARK: - Private Helpers

    @discardableResult
    private func startProcessTapLocked(
        session: ActiveSession,
        onWarning: @escaping @Sendable (String, String) -> Void,
        onError: @escaping @Sendable (String, String, Bool) -> Void
    ) -> Bool {
        guard #available(macOS 14.2, *) else {
            onError("DEVICE_ERROR", "CoreAudio Process Tap requires macOS 14.2 or later.", true)
            return false
        }
        guard let sysWriter = session.sysWavWriter else { return false }

        let tap = ProcessTapCapture(io: io)
        if let result = tap.start(
            target: session.target,
            excludeOwnPid: session.excludeOwnPid,
            allowGlobalAudioFallback: session.allowGlobalAudioFallback,
            wavWriter: sysWriter,
            onWarning: onWarning,
            onError: onError
        ) {
            session.processTapHolder = tap
            session.currentSource = result.currentSource
            return true
        } else {
            io.logError("ProcessTapCapture did not start; continuing with mic/remaining session.")
            return false
        }
    }

    private func stopProcessTapLocked(session: ActiveSession) {
        if #available(macOS 14.2, *), let tap = session.processTapHolder as? ProcessTapCapture {
            tap.stop()
        }
        session.processTapHolder = nil
    }

    private func startHeartbeatTimerLocked(session: ActiveSession) {
        session.heartbeatTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: captureQueue)
        timer.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2))
        timer.setEventHandler { [weak self] in
            self?.emitHeartbeatLocked()
        }
        timer.resume()
        session.heartbeatTimer = timer
    }

    private func emitHeartbeatLocked() {
        guard let session = activeSession else { return }
        let nowNs = OutgoingEvent.monotonicNowNs()
        let durationMs = nowNs >= session.t0MonotonicNs
            ? Int64((nowNs - session.t0MonotonicNs) / 1_000_000)
            : max(0, OutgoingEvent.unixNowMs() - session.startedAtUnixMs)

        let metrics = session.screenEngine?.currentMetrics() ?? ScreenCaptureEngine.MetricsSnapshot(videoFrames: 0, droppedFrames: 0)
        let micDb = session.micWavWriter?.currentRmsDb(nowMonotonicNs: nowNs) ?? -60.0
        let sysDb = session.sysWavWriter?.currentRmsDb(nowMonotonicNs: nowNs) ?? -60.0
        let micDrift = session.micWavWriter?.currentDriftMs(nowMonotonicNs: nowNs) ?? 0.0
        let diskFreeMb = queryDiskFreeMb(at: session.outputDir)

        io.emit(.heartbeat(
            durationMs: durationMs,
            videoFrames: metrics.videoFrames,
            droppedFrames: metrics.droppedFrames,
            micRmsDb: micDb,
            sysRmsDb: sysDb,
            micDriftMs: micDrift,
            diskFreeMb: diskFreeMb,
            currentSource: session.currentSource
        ))
    }

    private func writeSessionLock(session: ActiveSession) {
        let lock = SessionLockFile(
            schemaVersion: 1,
            meetingId: session.meetingId,
            helperPid: getpid(),
            startedAtUnixMs: session.startedAtUnixMs,
            outputDir: session.outputDir.path,
            captureMode: session.captureMode,
            micRelPath: session.micWavWriter != nil ? "mic.wav" : nil,
            sysRelPath: session.sysWavWriter != nil ? "sys.wav" : nil,
            videoRelPath: session.captureMode == "video_audio" ? "video.mp4" : session.finalizedVideoTrack?.relPath,
            manifestRelPath: "recording_manifest.json"
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            let data = try encoder.encode(lock)
            let lockURL = session.outputDir.appendingPathComponent("session.lock.json")
            try data.write(to: lockURL, options: .atomic)
        } catch {
            io.logError("Failed to write session.lock.json: \(error)")
        }
    }

    private func queryDiskFreeMb(at directory: URL) -> Int64 {
        do {
            let values = try directory.resourceValues(forKeys: [
                .volumeAvailableCapacityForImportantUsageKey,
                .volumeAvailableCapacityKey
            ])
            if let important = values.volumeAvailableCapacityForImportantUsage, important > 0 {
                return important / (1024 * 1024)
            }
            if let standard = values.volumeAvailableCapacity, standard > 0 {
                return Int64(standard) / (1024 * 1024)
            }
        } catch {
            // Fall back to statfs below.
        }
        var stat = statfs()
        if statfs(directory.path, &stat) == 0 {
            let freeBytes = UInt64(stat.f_bavail) * UInt64(stat.f_bsize)
            return Int64(freeBytes / (1024 * 1024))
        }
        return 0
    }

    private func fileExistsNonEmpty(_ url: URL, minBytes: Int64) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value
        else {
            return false
        }
        return size >= minBytes
    }
}

private final class StartupErrorTracker: @unchecked Sendable {
    private struct Entry: Sendable {
        let code: String
        let message: String
        let priority: Int
    }

    private let lock = OSAllocatedUnfairLock<Entry?>(initialState: nil)

    func record(code: String, message: String) {
        let prio = Self.priority(for: code)
        lock.withLock { current in
            if let existing = current, existing.priority >= prio {
                return
            }
            current = Entry(code: code, message: message, priority: prio)
        }
    }

    func primary(defaultCode: String, defaultMessage: String) -> (code: String, message: String) {
        lock.withLock { current in
            if let existing = current {
                return (existing.code, existing.message)
            }
            return (defaultCode, defaultMessage)
        }
    }

    private static func priority(for code: String) -> Int {
        switch code {
        case "PERMISSION_DENIED_SCREEN": return 30
        case "PERMISSION_DENIED_AUDIO": return 25
        case "PERMISSION_DENIED_MIC": return 20
        case "DEVICE_ERROR": return 10
        default: return 5
        }
    }
}
