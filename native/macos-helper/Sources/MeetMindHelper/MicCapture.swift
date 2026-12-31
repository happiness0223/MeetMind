import AVFoundation
import CoreAudio
import Foundation
import os

/// Local microphone capture via AVAudioEngine.
/// Audit invariant (#7 P0-5): NEVER enable VPIO (`setVoiceProcessingEnabled(true)`).
/// Listens for `AVAudioEngineConfigurationChange` (e.g. Bluetooth HFP/SCO), hot-rebuilds tap,
/// zero-fills elapsed gap via monotonic clock, and emits `mic_route_changed` warning.
public final class MicCapture: @unchecked Sendable {
    public typealias SamplesHandler = @Sendable ([Int16]) -> Void
    public typealias WarningHandler = @Sendable (_ code: String, _ message: String) -> Void
    public typealias ErrorHandler = @Sendable (_ code: String, _ message: String, _ recoverable: Bool) -> Void

    /// Reference-backed lock box holding an optional closure outside `OSAllocatedUnfairLock<State>`.
    /// Storing `@Sendable ([Int16]) -> Void` directly inside `OSAllocatedUnfairLock<SamplesHandler?>`
    /// triggers a Swift 6.4.4 compiler bug where `withLock { $0 }` reabstracts and writes a newly
    /// wrapped thunk back into the lock on every audio callback, leaking heap boxes and overflowing
    /// the tap callback thread stack (~11 min at ~100 ms/callback).
    private final class SamplesHandlerBox: @unchecked Sendable {
        private let lock = OSAllocatedUnfairLock()
        private var handler: SamplesHandler?

        func set(_ newHandler: SamplesHandler?) {
            lock.withLock {
                handler = newHandler
            }
        }

        func invoke(_ samples: [Int16]) {
            let current = lock.withLock { handler }
            current?(samples)
        }
    }

    private let micQueue = DispatchQueue(label: "com.meetmind.helper.mic", qos: .userInitiated)
    private let resamplerLock = OSAllocatedUnfairLock()
    private let resampler = AudioResampler()
    private let samplesHandlerBox = SamplesHandlerBox()

    private let io: ProtocolIO
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var defaultInputListenerBlock: AudioObjectPropertyListenerBlock?
    private var retryWorkItem: DispatchWorkItem?
    private var rebuildAttempt: Int = 0
    private var wavWriter: WavWriter?
    private var onWarning: WarningHandler?
    private var onError: ErrorHandler?
    private var isRunning: Bool = false
    private var isRebuilding: Bool = false

    public init(io: ProtocolIO) {
        self.io = io
    }

    /// Starts mic capture synchronously on `micQueue`. Returns true if capture started cleanly.
    @discardableResult
    public func start(
        wavWriter: WavWriter,
        onSamples: SamplesHandler?,
        onWarning: @escaping WarningHandler,
        onError: @escaping ErrorHandler
    ) -> Bool {
        micQueue.sync {
            self.wavWriter = wavWriter
            self.samplesHandlerBox.set(onSamples)
            self.onWarning = onWarning
            self.onError = onError

            var auth = AVCaptureDevice.authorizationStatus(for: .audio)
            if auth == .notDetermined {
                io.logError("Microphone permission not_determined; requesting access before starting AVAudioEngine.")
                let grantedLock = OSAllocatedUnfairLock<Bool>(initialState: false)
                let sema = DispatchSemaphore(value: 0)
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    grantedLock.withLock { $0 = granted }
                    sema.signal()
                }
                let waited = sema.wait(timeout: .now() + .seconds(15))
                if waited == .timedOut {
                    io.logError("Timed out waiting for microphone permission prompt.")
                }
                auth = AVCaptureDevice.authorizationStatus(for: .audio)
                let wasGranted = grantedLock.withLock { $0 } || auth == .authorized
                if !wasGranted {
                    io.logError("Microphone permission not granted after prompt; continuing without mic capture.")
                    onError("PERMISSION_DENIED_MIC", "Microphone permission was not granted.", true)
                    return false
                }
            } else if auth == .denied || auth == .restricted {
                io.logError("Microphone permission denied/restricted; continuing without mic capture.")
                onError("PERMISSION_DENIED_MIC", "Microphone permission denied or restricted.", true)
                return false
            }

            guard ProcessProbe.hasDefaultInputDevice() else {
                io.logError("No default microphone input device found; continuing without mic capture.")
                onError("DEVICE_ERROR", "No default microphone input device available.", true)
                return false
            }

            self.isRunning = true
            self.rebuildAttempt = 0
            installDefaultInputListenerLocked()
            let started = startEngineLocked(isRebuild: false)
            if !started {
                removeDefaultInputListenerLocked()
                self.isRunning = false
            }
            return started
        }
    }

    /// Updates or clears the secondary samples consumer (e.g. detaching video AudioMixBuffer on switch_mode).
    public func setSamplesHandler(_ handler: SamplesHandler?) {
        samplesHandlerBox.set(handler)
    }

    public func stop() {
        micQueue.sync {
            isRunning = false
            isRebuilding = false
            rebuildAttempt = 0
            retryWorkItem?.cancel()
            retryWorkItem = nil
            removeDefaultInputListenerLocked()
            teardownEngineLocked()
            wavWriter = nil
            samplesHandlerBox.set(nil)
            onWarning = nil
            onError = nil
        }
    }

    private func startEngineLocked(isRebuild: Bool) -> Bool {
        teardownEngineLocked()

        let newEngine = AVAudioEngine()
        let inputNode = newEngine.inputNode

        // Explicitly ensure Voice Processing IO is NEVER enabled (avoids WebRTC conflicts in meeting apps).
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            io.logError("Mic input format invalid (sampleRate=\(inputFormat.sampleRate), ch=\(inputFormat.channelCount)).")
            if !isRebuild {
                onError?("DEVICE_ERROR", "Microphone input format unavailable (no active audio hardware or permission blocked).", true)
            }
            return false
        }

        resamplerLock.withLock {
            resampler.reset()
        }

        let writer = self.wavWriter

        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            guard let self else { return }
            let nowNs = OutgoingEvent.monotonicNowNs()
            self.resamplerLock.lock()
            let pcm16 = self.resampler.convert(buffer: buffer)
            self.resamplerLock.unlock()
            guard !pcm16.isEmpty else { return }
            writer?.writeSamples(pcm16, nowMonotonicNs: nowNs)
            self.samplesHandlerBox.invoke(pcm16)
        }

        let observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: newEngine,
            queue: nil
        ) { [weak self] _ in
            guard let self else { return }
            self.micQueue.async {
                self.handleConfigurationChangeLocked()
            }
        }

        do {
            newEngine.prepare()
            try newEngine.start()
            self.engine = newEngine
            self.configObserver = observer
            io.logError("MicCapture started (sampleRate=\(Int(inputFormat.sampleRate)), channels=\(inputFormat.channelCount), rebuild=\(isRebuild)).")
            return true
        } catch {
            NotificationCenter.default.removeObserver(observer)
            inputNode.removeTap(onBus: 0)
            newEngine.stop()
            io.logError("MicCapture failed to start AVAudioEngine: \(error)")
            if !isRebuild {
                let authNow = AVCaptureDevice.authorizationStatus(for: .audio)
                if authNow == .denied || authNow == .restricted {
                    onError?("PERMISSION_DENIED_MIC", "Microphone permission denied when starting audio engine.", true)
                } else {
                    onError?("DEVICE_ERROR", "Failed to start microphone capture: \(error.localizedDescription)", true)
                }
            }
            return false
        }
    }

    private func handleConfigurationChangeLocked() {
        guard isRunning, !isRebuilding else { return }
        isRebuilding = true
        retryWorkItem?.cancel()
        retryWorkItem = nil

        let gapStartNs = wavWriter?.lastSampleMonotonicNs() ?? 0
        io.logError("AVAudioEngineConfigurationChange detected; rebuilding mic tap.")
        teardownEngineLocked()

        scheduleRebuildAttemptLocked(delayMs: 150, gapStartNs: gapStartNs)
    }

    private func scheduleRebuildAttemptLocked(delayMs: Int, gapStartNs: UInt64) {
        retryWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.retryWorkItem = nil
            guard self.isRunning else {
                self.isRebuilding = false
                return
            }

            guard ProcessProbe.hasDefaultInputDevice() else {
                self.isRebuilding = false
                self.onWarning?("mic_route_changed", "Microphone route changed and no input device is currently available; waiting for device reconnect.")
                self.scheduleBackoffRetryIfNeededLocked(gapStartNs: gapStartNs)
                return
            }

            let rebuilt = self.startEngineLocked(isRebuild: true)
            let nowNs = OutgoingEvent.monotonicNowNs()

            if rebuilt, gapStartNs > 0, nowNs > gapStartNs {
                let gapNs = nowNs - gapStartNs
                if gapNs > 20_000_000 { // > 20ms gap
                    let missingSamples = Int((Double(gapNs) / 1_000_000_000.0) * Double(WavWriter.sampleRate))
                    self.wavWriter?.writeSilence(sampleCount: missingSamples, nowMonotonicNs: nowNs)
                }
            }

            self.isRebuilding = false
            if rebuilt {
                self.rebuildAttempt = 0
                self.onWarning?("mic_route_changed", "Microphone route changed (e.g. Bluetooth HFP/SCO); audio tap rebuilt and gap zero-filled.")
            } else {
                self.onWarning?("mic_route_changed", "Microphone route changed and tap rebuild failed; retrying on backoff or device reconnect.")
                self.scheduleBackoffRetryIfNeededLocked(gapStartNs: gapStartNs)
            }
        }
        retryWorkItem = work
        micQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: work)
    }

    private func scheduleBackoffRetryIfNeededLocked(gapStartNs: UInt64) {
        guard isRunning, rebuildAttempt < 5 else { return }
        let delays = [500, 1_000, 2_000, 4_000, 6_000]
        let delayMs = delays[min(rebuildAttempt, delays.count - 1)]
        rebuildAttempt += 1
        isRebuilding = true
        scheduleRebuildAttemptLocked(delayMs: delayMs, gapStartNs: gapStartNs)
    }

    private func installDefaultInputListenerLocked() {
        removeDefaultInputListenerLocked()
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self else { return }
            self.micQueue.async {
                guard self.isRunning, self.engine == nil, !self.isRebuilding else { return }
                self.rebuildAttempt = 0
                self.isRebuilding = true
                let gapStartNs = self.wavWriter?.lastSampleMonotonicNs() ?? 0
                self.scheduleRebuildAttemptLocked(delayMs: 150, gapStartNs: gapStartNs)
            }
        }
        let status = AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            micQueue,
            block
        )
        if status == noErr {
            defaultInputListenerBlock = block
        }
    }

    private func removeDefaultInputListenerLocked() {
        guard let block = defaultInputListenerBlock else { return }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectRemovePropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            micQueue,
            block
        )
        defaultInputListenerBlock = nil
    }

    private func teardownEngineLocked() {
        if let observer = configObserver {
            NotificationCenter.default.removeObserver(observer)
            configObserver = nil
        }
        if let existing = engine {
            existing.inputNode.removeTap(onBus: 0)
            existing.stop()
            engine = nil
        }
    }
}
