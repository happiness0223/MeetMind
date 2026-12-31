import AVFoundation
import CoreAudio
import Foundation
import os

/// macOS 14.2+ CoreAudio Process Tap capture engine for audio-only mode (#7 P0-3).
/// Captures target process audio (or global tap excluding own PIDs) WITHOUT calling ScreenCaptureKit.
@available(macOS 14.2, *)
public final class ProcessTapCapture: @unchecked Sendable {
    public typealias WarningHandler = @Sendable (_ code: String, _ message: String) -> Void
    public typealias ErrorHandler = @Sendable (_ code: String, _ message: String, _ recoverable: Bool) -> Void

    public struct StartResult: Sendable {
        public let currentSource: String
        public let usedGlobalFallback: Bool
    }

    private struct TapMetrics: Sendable {
        var ioCallbacks: Int64 = 0
        var sawNonZeroAudio: Bool = false
    }

    private let lifecycleQueue = DispatchQueue(label: "com.meetmind.helper.processtap.lifecycle", qos: .userInitiated)
    private let ioQueue = DispatchQueue(label: "com.meetmind.helper.processtap.io", qos: .userInitiated)
    private let metricsLock = OSAllocatedUnfairLock(initialState: TapMetrics())
    private let resampler = AudioResampler()
    private let io: ProtocolIO

    private var tapID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateDeviceID: AudioDeviceID = AudioDeviceID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private var silentWatchdogTimer: DispatchSourceTimer?
    private var isStarted: Bool = false

    public init(io: ProtocolIO) {
        self.io = io
    }

    deinit {
        stop()
    }

    public func start(
        target: CaptureTarget,
        excludeOwnPid: Int32?,
        allowGlobalAudioFallback: Bool,
        wavWriter: WavWriter,
        onWarning: @escaping WarningHandler,
        onError: @escaping ErrorHandler
    ) -> StartResult? {
        lifecycleQueue.sync {
            stopLocked()

            let targetObjects = ProcessProbe.resolveCoreAudioProcessObjectIDs(
                targetPids: target.pids,
                targetBundleIds: target.bundleIds
            )

            let tapDescription: CATapDescription
            let currentSource: String
            var usedGlobalFallback = false

            if !targetObjects.isEmpty {
                tapDescription = CATapDescription(stereoMixdownOfProcesses: targetObjects)
                currentSource = "process_tap:target(\(targetObjects.count))"
                io.logError("ProcessTapCapture targeting \(targetObjects.count) CoreAudio process object(s).")
            } else if (target.pids.isEmpty && target.bundleIds.isEmpty) || allowGlobalAudioFallback {
                var excludePids: [Int32] = [getpid()]
                if let own = excludeOwnPid, own > 0 {
                    excludePids.append(own)
                }
                let excludeObjects = ProcessProbe.resolveCoreAudioProcessObjectIDs(forPids: excludePids)
                tapDescription = CATapDescription(stereoGlobalTapButExcludeProcesses: excludeObjects)
                currentSource = "process_tap:global"
                usedGlobalFallback = true
                onWarning(
                    "audio_tap_fallback_global",
                    "Target meeting audio process not active yet; falling back to global CoreAudio Process Tap excluding MeetMind."
                )
                io.logError("ProcessTapCapture using global fallback tap (excluding \(excludeObjects.count) own audio object(s)).")
            } else {
                onError("DEVICE_ERROR", "No matching CoreAudio process found for target and global fallback is disabled.", true)
                return nil
            }

            tapDescription.name = "MeetMind Process Tap"
            tapDescription.uuid = UUID()
            tapDescription.isPrivate = true
            tapDescription.muteBehavior = .unmuted

            var newTapID = AudioObjectID(kAudioObjectUnknown)
            let tapStatus = AudioHardwareCreateProcessTap(tapDescription, &newTapID)
            guard tapStatus == noErr, newTapID != AudioObjectID(kAudioObjectUnknown) else {
                ProcessProbe.markSystemAudioDenied()
                io.logError("AudioHardwareCreateProcessTap failed (OSStatus=\(tapStatus), tapID=\(newTapID)).")
                onError(
                    "PERMISSION_DENIED_AUDIO",
                    "Failed to create CoreAudio Process Tap (OSStatus \(tapStatus), tapID \(newTapID)). Grant System Audio Recording permission in System Settings.",
                    true
                )
                return nil
            }
            self.tapID = newTapID

            guard let tapASBD = readTapFormat(tapID: newTapID) else {
                io.logError("Failed to read kAudioTapPropertyFormat for tap \(newTapID).")
                stopLocked()
                onError("DEVICE_ERROR", "Failed to read CoreAudio Process Tap stream format.", true)
                return nil
            }

            guard let aggID = createAggregateDevice(tapUUID: tapDescription.uuid.uuidString) else {
                stopLocked()
                onError("DEVICE_ERROR", "Failed to create private CoreAudio aggregate device for Process Tap.", true)
                return nil
            }
            self.aggregateDeviceID = aggID

            self.resampler.reset()
            self.metricsLock.withLock { $0 = TapMetrics() }

            var newIOProcID: AudioDeviceIOProcID?
            let capturedASBD = tapASBD
            let resamplerRef = self.resampler
            let metricsRef = self.metricsLock

            let ioProcStatus = AudioDeviceCreateIOProcIDWithBlock(
                &newIOProcID,
                aggID,
                ioQueue
            ) { _, inInputData, _, _, _ in
                let nowNs = OutgoingEvent.monotonicNowNs()
                let samples = resamplerRef.convert(audioBufferList: inInputData, asbd: capturedASBD)

                let alreadySawNonZero = metricsRef.withLock { state -> Bool in
                    state.ioCallbacks += 1
                    return state.sawNonZeroAudio
                }

                if !samples.isEmpty {
                    if !alreadySawNonZero && samples.contains(where: { $0 != 0 }) {
                        let firstNonZero = metricsRef.withLock { state -> Bool in
                            if state.sawNonZeroAudio { return false }
                            state.sawNonZeroAudio = true
                            return true
                        }
                        if firstNonZero {
                            ProcessProbe.markSystemAudioGranted()
                        }
                    }
                    wavWriter.writeSamples(samples, nowMonotonicNs: nowNs)
                }
            }

            guard ioProcStatus == noErr, let validProcID = newIOProcID else {
                io.logError("AudioDeviceCreateIOProcIDWithBlock failed with OSStatus=\(ioProcStatus).")
                stopLocked()
                onError("DEVICE_ERROR", "Failed to attach IOProc to Process Tap aggregate device (OSStatus \(ioProcStatus)).", true)
                return nil
            }
            self.ioProcID = validProcID

            let startStatus = AudioDeviceStart(aggID, validProcID)
            guard startStatus == noErr else {
                ProcessProbe.markSystemAudioDenied()
                io.logError("AudioDeviceStart failed with OSStatus=\(startStatus).")
                stopLocked()
                onError(
                    "PERMISSION_DENIED_AUDIO",
                    "Failed to start CoreAudio Process Tap IO (OSStatus \(startStatus)).",
                    true
                )
                return nil
            }

            self.isStarted = true

            // 4-second silent-tap watchdog: detects macOS silent-zero tap when System Audio Recording permission is denied.
            // Only compare against global external audio when using global fallback; for targeted process taps,
            // check whether the targeted CoreAudio process objects themselves are actively outputting audio
            // so background music/browsers never falsely abort a silent meeting lobby.
            var excludedForWatchdog: [Int32] = [getpid()]
            if let own = excludeOwnPid, own > 0 {
                excludedForWatchdog.append(own)
            }
            let targetObjectSet = Set(targetObjects)
            let watchdogIsGlobal = usedGlobalFallback
            let watchdog = DispatchSource.makeTimerSource(queue: lifecycleQueue)
            watchdog.schedule(deadline: .now() + .seconds(4))
            watchdog.setEventHandler { [weak self] in
                guard let self, self.isStarted else { return }
                let snap = self.metricsLock.withLock { $0 }
                let expectedAudioActive: Bool
                if watchdogIsGlobal {
                    expectedAudioActive = ProcessProbe.hasActiveExternalAudioOutput(excludingPids: excludedForWatchdog)
                } else {
                    expectedAudioActive = ProcessProbe.listCoreAudioProcesses().contains { entry in
                        targetObjectSet.contains(entry.objectID) && entry.isRunningOutput
                    }
                }
                if snap.ioCallbacks > 0 && !snap.sawNonZeroAudio && expectedAudioActive {
                    self.io.logError("Silent-tap watchdog triggered: \(snap.ioCallbacks) IO callbacks produced 0 non-zero samples while captured audio source is active.")
                    DispatchQueue.global(qos: .userInitiated).async {
                        onError(
                            "PERMISSION_DENIED_AUDIO",
                            "System audio stream is silent while system output is active — please grant System Audio Recording Only permission in System Settings.",
                            true
                        )
                    }
                }
            }
            watchdog.resume()
            self.silentWatchdogTimer = watchdog

            io.logError("ProcessTapCapture started cleanly (rate=\(Int(tapASBD.mSampleRate)), ch=\(tapASBD.mChannelsPerFrame)).")
            return StartResult(currentSource: currentSource, usedGlobalFallback: usedGlobalFallback)
        }
    }

    public func stop() {
        lifecycleQueue.sync {
            stopLocked()
        }
    }

    private func stopLocked() {
        silentWatchdogTimer?.cancel()
        silentWatchdogTimer = nil

        if isStarted, aggregateDeviceID != AudioDeviceID(kAudioObjectUnknown), let procID = ioProcID {
            _ = AudioDeviceStop(aggregateDeviceID, procID)
            isStarted = false
        }
        // Drain any in-flight IO callbacks before destroying resources.
        ioQueue.sync {}

        if let procID = ioProcID, aggregateDeviceID != AudioDeviceID(kAudioObjectUnknown) {
            _ = AudioDeviceDestroyIOProcID(aggregateDeviceID, procID)
            ioProcID = nil
        }
        if aggregateDeviceID != AudioDeviceID(kAudioObjectUnknown) {
            _ = AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = AudioDeviceID(kAudioObjectUnknown)
        }
        if tapID != AudioObjectID(kAudioObjectUnknown) {
            _ = AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
    }

    private func readTapFormat(tapID: AudioObjectID) -> AudioStreamBasicDescription? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &asbd)
        guard status == noErr, asbd.mSampleRate > 0, asbd.mChannelsPerFrame > 0 else {
            return nil
        }
        return asbd
    }

    private func createAggregateDevice(tapUUID: String) -> AudioDeviceID? {
        let aggregateUID = "com.meetmind.helper.agg.\(UUID().uuidString)"
        let tapEntry: [String: Any] = [
            kAudioSubTapUIDKey: tapUUID,
            kAudioSubTapDriftCompensationKey: true
        ]

        // Prefer tap-only private aggregate device (never disturbs Bluetooth headset mic profiles).
        let tapOnlyDescription: [String: Any] = [
            kAudioAggregateDeviceNameKey: "MeetMind-ProcessTap",
            kAudioAggregateDeviceUIDKey: aggregateUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [tapEntry]
        ]

        var aggID = AudioDeviceID(kAudioObjectUnknown)
        let status = AudioHardwareCreateAggregateDevice(tapOnlyDescription as CFDictionary, &aggID)
        if status == noErr, aggID != AudioDeviceID(kAudioObjectUnknown) {
            return aggID
        }

        io.logError("Tap-only aggregate device creation returned OSStatus=\(status); retrying with default output clock subdevice.")

        guard let outputUID = ProcessProbe.queryDefaultOutputDeviceUID() else {
            return nil
        }

        let fallbackDescription: [String: Any] = [
            kAudioAggregateDeviceNameKey: "MeetMind-ProcessTap",
            kAudioAggregateDeviceUIDKey: "\(aggregateUID)-fb",
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [
                [kAudioSubDeviceUIDKey: outputUID]
            ],
            kAudioAggregateDeviceTapListKey: [tapEntry]
        ]

        aggID = AudioDeviceID(kAudioObjectUnknown)
        let fbStatus = AudioHardwareCreateAggregateDevice(fallbackDescription as CFDictionary, &aggID)
        guard fbStatus == noErr, aggID != AudioDeviceID(kAudioObjectUnknown) else {
            io.logError("Fallback aggregate device creation failed with OSStatus=\(fbStatus).")
            return nil
        }
        return aggID
    }
}
