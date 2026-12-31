import AppKit
import AVFoundation
import CoreAudio
import CoreGraphics
import Darwin
import Foundation
import os

/// Zero-TCC CoreAudio + Window Geometry + Process Tree Probe (#7 P0-2).
/// CRITICAL RED LINE: NEVER call SCShareableContent anywhere in this file!
public enum ProcessProbe {
    public struct CoreAudioProcessEntry: Sendable {
        public let objectID: AudioObjectID
        public let pid: Int32
        public let bundleId: String?
        public let isRunningInput: Bool
        public let isRunningOutput: Bool
    }

    public struct PermissionRequestResult: Sendable {
        public let permissions: PermissionStatus
        public let status: String
        public let prompted: Bool
        public let needsSystemSettings: Bool
        public let detail: String?
        public let osStatus: Int32?
    }

    private struct SystemAudioPermissionState: Sendable {
        var observedStatus: String? // "granted" | "denied"
        var verifiedByCapture: Bool = false
    }

    private struct ScreenRecordingPermissionState: Sendable {
        var observedStatus: String? // "granted" | "denied"
        var lastError: String?
    }

    private static let systemAudioStateLock = OSAllocatedUnfairLock(initialState: SystemAudioPermissionState())
    private static let screenRecordingStateLock = OSAllocatedUnfairLock(initialState: ScreenRecordingPermissionState())
    private static let systemAudioProbeQueue = DispatchQueue(label: "com.meetmind.helper.sysaudio-probe-serial", qos: .userInitiated)

    /// Read-only dynamic lookup for macOS `TCCAccessPreflight("kTCCServiceAudioCapture", nil)`.
    /// Never triggers a TCC prompt and gracefully returns `nil` if the symbol is unavailable.
    private enum TCCAudioCapturePreflight {
        private typealias PreflightFn = @convention(c) (CFString, CFDictionary?) -> Int32

        private static let preflightSymbol: PreflightFn? = {
            guard let handle = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW),
                  let sym = dlsym(handle, "TCCAccessPreflight")
            else {
                return nil
            }
            return unsafeBitCast(sym, to: PreflightFn.self)
        }()

        static func check() -> String? {
            guard let fn = preflightSymbol else { return nil }
            switch fn("kTCCServiceAudioCapture" as CFString, nil) {
            case 0: return "granted"
            case 1: return "denied"
            case 2: return "not_determined"
            default: return nil
            }
        }
    }

    private struct WindowAggregate {
        var largestLayer0WindowId: UInt32?
        var largestLayer0Width: Int = 0
        var largestLayer0Height: Int = 0
        var largestLayer0Area: Int = 0
        var largestLayer0Title: String?
        var visibleMainWindowCount: Int = 0
        var hasAnyVisibleWindow: Bool = false
        var hasLargeVisibleWindow: Bool = false
        var hasScreenShareOverlay: Bool = false
        var ownerName: String?
    }

    public static func supportsCoreAudioProcessTap() -> Bool {
        if #available(macOS 14.2, *) {
            return true
        }
        return false
    }

    public static func markSystemAudioGranted() {
        systemAudioStateLock.withLock { state in
            state.observedStatus = "granted"
            state.verifiedByCapture = true
        }
    }

    public static func markSystemAudioDenied() {
        systemAudioStateLock.withLock { state in
            state.observedStatus = "denied"
            state.verifiedByCapture = false
        }
    }

    public static func markScreenRecordingGranted() {
        screenRecordingStateLock.withLock { state in
            state.observedStatus = "granted"
            state.lastError = nil
        }
    }

    public static func markScreenRecordingDenied(reason: String? = nil) {
        screenRecordingStateLock.withLock { state in
            state.observedStatus = "denied"
            state.lastError = reason
        }
    }

    public static func observedScreenRecordingState() -> (status: String?, lastError: String?) {
        screenRecordingStateLock.withLock { state in
            (state.observedStatus, state.lastError)
        }
    }

    /// Clears a stale "denied" status back to nil ("not_determined") when a fresh CoreAudio
    /// probe starts cleanly (OSStatus == noErr) with silence, while preserving an already
    /// capture-verified "granted" state. Returns true if already verified granted.
    private static func reconcileSystemAudioCleanStartWithSilence() -> Bool {
        systemAudioStateLock.withLock { state in
            if state.verifiedByCapture && state.observedStatus == "granted" {
                return true
            }
            if state.observedStatus == "denied" {
                state.observedStatus = nil
                state.verifiedByCapture = false
            }
            return false
        }
    }

    /// Zero-TCC permission probe: NEVER calls SCShareableContent, CGRequestScreenCaptureAccess,
    /// AVCaptureDevice.requestAccess, or AudioDeviceStart.
    public static func checkPermissions() -> PermissionStatus {
        let micStatus: String
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            micStatus = "granted"
        case .denied, .restricted:
            micStatus = "denied"
        case .notDetermined:
            micStatus = "not_determined"
        @unknown default:
            micStatus = "not_determined"
        }

        // CGPreflightScreenCaptureAccess never presents a TCC prompt,
        // but can remain true on macOS 15+ after SCShareableContent rejects the process.
        let observedScreen = observedScreenRecordingState()
        let screenStatus: String
        if observedScreen.status == "denied" {
            screenStatus = "denied"
        } else {
            screenStatus = CGPreflightScreenCaptureAccess() ? "granted" : "not_determined"
        }

        let sysAudioSupported = supportsCoreAudioProcessTap()
        let observed = systemAudioStateLock.withLock { $0 }
        let sysAudioStatus: String
        let verifiedByCapture: Bool
        if !sysAudioSupported {
            sysAudioStatus = "unsupported"
            verifiedByCapture = false
        } else {
            let tccStatus = TCCAudioCapturePreflight.check()
            if tccStatus == "granted" || (observed.verifiedByCapture && observed.observedStatus == "granted") {
                sysAudioStatus = "granted"
                verifiedByCapture = observed.verifiedByCapture
            } else if let tccStatus {
                sysAudioStatus = tccStatus
                verifiedByCapture = false
            } else {
                sysAudioStatus = observed.observedStatus ?? "not_determined"
                verifiedByCapture = observed.verifiedByCapture
            }
        }

        return PermissionStatus(
            microphone: micStatus,
            systemAudio: sysAudioStatus,
            screenRecording: screenStatus,
            systemAudioVerifiedByCapture: verifiedByCapture,
            platformNotes: [
                "Background meeting detection uses CoreAudio process IO + CGWindowList geometry with zero TCC prompts.",
                "Audio-only mode uses CoreAudio Process Tap (macOS 14.2+, NSAudioCaptureUsageDescription) to avoid ScreenCaptureKit monthly re-prompts.",
                "Screen Recording permission is only required when recording in video_audio mode."
            ]
        )
    }

    /// Explicitly requests macOS TCC permission for the given kind ("microphone" | "screenRecording" | "systemAudio").
    /// Must only be invoked from user-triggered `request_permission` command, NEVER background polling.
    public static func requestPermission(
        kind: String,
        verifyScreenCapture: (() -> (granted: Bool, errorMessage: String?))? = nil
    ) -> PermissionRequestResult {
        switch kind {
        case "microphone":
            let auth = AVCaptureDevice.authorizationStatus(for: .audio)
            switch auth {
            case .authorized:
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.microphone,
                    prompted: false,
                    needsSystemSettings: false,
                    detail: "Microphone permission is granted.",
                    osStatus: nil
                )
            case .denied:
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.microphone,
                    prompted: false,
                    needsSystemSettings: true,
                    detail: "Microphone permission is denied. Enable access in System Settings -> Privacy & Security -> Microphone.",
                    osStatus: nil
                )
            case .restricted:
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.microphone,
                    prompted: false,
                    needsSystemSettings: true,
                    detail: "Microphone permission is restricted by system policy. Check Screen Time or System Settings -> Privacy & Security -> Microphone.",
                    osStatus: nil
                )
            case .notDetermined:
                let sema = DispatchSemaphore(value: 0)
                AVCaptureDevice.requestAccess(for: .audio) { _ in
                    sema.signal()
                }
                let waitResult = sema.wait(timeout: .now() + .seconds(30))
                let updated = checkPermissions()
                let status = updated.microphone
                let granted = status == "granted"
                let detail: String
                if granted {
                    detail = "Microphone permission was granted."
                } else if waitResult == .timedOut && status == "not_determined" {
                    detail = "Timed out waiting for microphone permission prompt (30s). Enable access in System Settings -> Privacy & Security -> Microphone."
                } else if status == "denied" {
                    detail = "Microphone permission was denied. Enable access in System Settings -> Privacy & Security -> Microphone."
                } else {
                    detail = "Microphone permission is still not determined. Enable access in System Settings -> Privacy & Security -> Microphone."
                }
                return PermissionRequestResult(
                    permissions: updated,
                    status: status,
                    prompted: true,
                    needsSystemSettings: !granted,
                    detail: detail,
                    osStatus: nil
                )
            @unknown default:
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.microphone,
                    prompted: false,
                    needsSystemSettings: true,
                    detail: "Microphone permission status is unavailable.",
                    osStatus: nil
                )
            }

        case "screenRecording":
            if CGPreflightScreenCaptureAccess() {
                if let verifyScreenCapture {
                    let probe = verifyScreenCapture()
                    if probe.granted {
                        markScreenRecordingGranted()
                        let current = checkPermissions()
                        return PermissionRequestResult(
                            permissions: current,
                            status: "granted",
                            prompted: false,
                            needsSystemSettings: false,
                            detail: "Screen Recording permission is granted and verified via ScreenCaptureKit.",
                            osStatus: nil
                        )
                    } else {
                        let errMsg = probe.errorMessage ?? "ScreenCaptureKit rejected access."
                        markScreenRecordingDenied(reason: errMsg)
                        let updated = checkPermissions()
                        return PermissionRequestResult(
                            permissions: updated,
                            status: "denied",
                            prompted: true,
                            needsSystemSettings: true,
                            detail: "ScreenCaptureKit check failed (\(errMsg)). If the checkbox is already enabled in System Settings -> Privacy & Security -> Screen & System Audio Recording, select the app, click '-' to remove it, re-add it, and restart MeetMind.",
                            osStatus: nil
                        )
                    }
                }
                markScreenRecordingGranted()
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.screenRecording,
                    prompted: false,
                    needsSystemSettings: false,
                    detail: "Screen Recording permission is granted.",
                    osStatus: nil
                )
            }
            _ = CGRequestScreenCaptureAccess()
            let updated = checkPermissions()
            let granted = updated.screenRecording == "granted"
            return PermissionRequestResult(
                permissions: updated,
                status: updated.screenRecording,
                prompted: true,
                needsSystemSettings: !granted,
                detail: granted
                    ? "Screen Recording permission was granted."
                    : "Screen Recording permission requested via CGRequestScreenCaptureAccess(). Enable access in System Settings -> Privacy & Security -> Screen & System Audio Recording and restart if prompted.",
                osStatus: nil
            )

        case "systemAudio":
            guard #available(macOS 14.2, *) else {
                let current = checkPermissions()
                return PermissionRequestResult(
                    permissions: current,
                    status: current.systemAudio,
                    prompted: false,
                    needsSystemSettings: false,
                    detail: "CoreAudio Process Tap requires macOS 14.2 or later.",
                    osStatus: nil
                )
            }
            // ALWAYS re-run the lightweight 1-second CoreAudio Process Tap + AudioDeviceStart() probe
            // on every user click; serialize probes so concurrent clicks cannot race on CoreAudio state.
            return systemAudioProbeQueue.sync {
                probeSystemAudioPermission()
            }

        default:
            return PermissionRequestResult(
                permissions: checkPermissions(),
                status: "unsupported",
                prompted: false,
                needsSystemSettings: false,
                detail: "Unknown permission kind: \(kind)",
                osStatus: nil
            )
        }
    }

    @available(macOS 14.2, *)
    private static func probeSystemAudioPermission() -> PermissionRequestResult {
        if TCCAudioCapturePreflight.check() == "granted" {
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "granted",
                prompted: false,
                needsSystemSettings: false,
                detail: nil,
                osStatus: 0
            )
        }

        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        tapDesc.name = "MeetMind Permission Probe"
        tapDesc.uuid = UUID()
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var tapID = AudioObjectID(kAudioObjectUnknown)
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &tapID)
        guard tapStatus == noErr, tapID != AudioObjectID(kAudioObjectUnknown) else {
            let failedStatus: OSStatus = tapStatus != noErr ? tapStatus : kAudioHardwareUnspecifiedError
            markSystemAudioDenied()
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "denied",
                prompted: true,
                needsSystemSettings: true,
                detail: "AudioHardwareCreateProcessTap failed (OSStatus=\(failedStatus)). Enable System Audio Recording Only in System Settings -> Privacy & Security -> Screen & System Audio Recording.",
                osStatus: Int32(failedStatus)
            )
        }

        // Read tap stream format to accurately detect non-zero PCM samples.
        var asbd = AudioStreamBasicDescription()
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nil, &fmtSize, &asbd)

        var aggID = AudioDeviceID(kAudioObjectUnknown)
        var ioProcID: AudioDeviceIOProcID?
        var deviceStarted = false
        let probeQueue = DispatchQueue(label: "com.meetmind.helper.sysaudio-probe", qos: .userInitiated)

        defer {
            if aggID != AudioDeviceID(kAudioObjectUnknown), let proc = ioProcID {
                if deviceStarted {
                    _ = AudioDeviceStop(aggID, proc)
                }
                probeQueue.sync {}
                _ = AudioDeviceDestroyIOProcID(aggID, proc)
            }
            if aggID != AudioDeviceID(kAudioObjectUnknown) {
                _ = AudioHardwareDestroyAggregateDevice(aggID)
            }
            _ = AudioHardwareDestroyProcessTap(tapID)
        }

        let tapEntry: [String: Any] = [
            kAudioSubTapUIDKey: tapDesc.uuid.uuidString,
            kAudioSubTapDriftCompensationKey: true
        ]
        let aggUID = "com.meetmind.helper.probe.\(UUID().uuidString)"
        let tapOnlyDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "MeetMind-PermissionProbe",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [tapEntry]
        ]

        var aggStatus = AudioHardwareCreateAggregateDevice(tapOnlyDesc as CFDictionary, &aggID)
        if aggStatus != noErr || aggID == AudioDeviceID(kAudioObjectUnknown),
           let outputUID = queryDefaultOutputDeviceUID()
        {
            if aggID != AudioDeviceID(kAudioObjectUnknown) {
                _ = AudioHardwareDestroyAggregateDevice(aggID)
                aggID = AudioDeviceID(kAudioObjectUnknown)
            }
            let fbDesc: [String: Any] = [
                kAudioAggregateDeviceNameKey: "MeetMind-PermissionProbe",
                kAudioAggregateDeviceUIDKey: "\(aggUID)-fb",
                kAudioAggregateDeviceMainSubDeviceKey: outputUID,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceIsStackedKey: false,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
                kAudioAggregateDeviceTapListKey: [tapEntry]
            ]
            aggStatus = AudioHardwareCreateAggregateDevice(fbDesc as CFDictionary, &aggID)
        }

        guard aggStatus == noErr, aggID != AudioDeviceID(kAudioObjectUnknown) else {
            let failedStatus: OSStatus = aggStatus != noErr ? aggStatus : kAudioHardwareUnspecifiedError
            markSystemAudioDenied()
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "denied",
                prompted: true,
                needsSystemSettings: true,
                detail: "AudioHardwareCreateAggregateDevice failed (OSStatus=\(failedStatus)). Enable System Audio Recording Only in System Settings -> Privacy & Security -> Screen & System Audio Recording.",
                osStatus: Int32(failedStatus)
            )
        }

        let nonZeroState = OSAllocatedUnfairLock<Bool>(initialState: false)
        let sema = DispatchSemaphore(value: 0)
        let isFloat32 = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 && asbd.mBitsPerChannel == 32
        let isInt16 = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 && asbd.mBitsPerChannel == 16

        let ioProcStatus = AudioDeviceCreateIOProcIDWithBlock(&ioProcID, aggID, probeQueue) { _, inInputData, _, _, _ in
            if nonZeroState.withLock({ $0 }) { return }
            if Self.audioBufferListHasNonZeroSamples(inInputData, isFloat32: isFloat32, isInt16: isInt16) {
                let firstHit = nonZeroState.withLock { flag -> Bool in
                    if flag { return false }
                    flag = true
                    return true
                }
                if firstHit {
                    sema.signal()
                }
            }
        }

        guard ioProcStatus == noErr, let validProc = ioProcID else {
            let failedStatus: OSStatus = ioProcStatus != noErr ? ioProcStatus : kAudioHardwareUnspecifiedError
            markSystemAudioDenied()
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "denied",
                prompted: true,
                needsSystemSettings: true,
                detail: "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus=\(failedStatus)). Enable System Audio Recording Only in System Settings -> Privacy & Security -> Screen & System Audio Recording.",
                osStatus: Int32(failedStatus)
            )
        }

        // AudioDeviceStart() is what actually triggers macOS kTCCServiceAudioCapture consent & registration.
        let startStatus = AudioDeviceStart(aggID, validProc)
        guard startStatus == noErr else {
            markSystemAudioDenied()
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "denied",
                prompted: true,
                needsSystemSettings: true,
                detail: "AudioDeviceStart failed (OSStatus=\(startStatus)). Enable System Audio Recording Only in System Settings -> Privacy & Security -> Screen & System Audio Recording.",
                osStatus: Int32(startStatus)
            )
        }
        deviceStarted = true

        var sawNonZero = false
        var grantedByTcc = false
        for _ in 0..<5 {
            if sema.wait(timeout: .now() + .milliseconds(200)) == .success {
                sawNonZero = true
                break
            }
            if nonZeroState.withLock({ $0 }) {
                sawNonZero = true
                break
            }
            if TCCAudioCapturePreflight.check() == "granted" {
                grantedByTcc = true
                break
            }
        }
        sawNonZero = sawNonZero || nonZeroState.withLock { $0 }
        let postTcc = TCCAudioCapturePreflight.check()
        grantedByTcc = grantedByTcc || postTcc == "granted"

        if sawNonZero || grantedByTcc {
            if sawNonZero {
                markSystemAudioGranted()
            }
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "granted",
                prompted: true,
                needsSystemSettings: false,
                detail: nil,
                osStatus: 0
            )
        }

        if postTcc == "denied" {
            markSystemAudioDenied()
            let updated = checkPermissions()
            return PermissionRequestResult(
                permissions: updated,
                status: "denied",
                prompted: true,
                needsSystemSettings: true,
                detail: "CoreAudio Process Tap started (OSStatus=0) with silence; kTCCServiceAudioCapture preflight is denied. Enable System Audio Recording Only in System Settings -> Privacy & Security -> Screen & System Audio Recording.",
                osStatus: 0
            )
        }

        // AudioDeviceStart succeeded (OSStatus=0) with only silence and TCC is still not_determined/unavailable.
        // Clear any stale "denied" status back to "not_determined" unless already verified granted.
        let alreadyVerifiedGranted = reconcileSystemAudioCleanStartWithSilence()
        let updated = checkPermissions()
        if alreadyVerifiedGranted {
            return PermissionRequestResult(
                permissions: updated,
                status: "granted",
                prompted: true,
                needsSystemSettings: false,
                detail: "CoreAudio Process Tap probe started cleanly (OSStatus=0); system audio was previously verified and is currently silent.",
                osStatus: 0
            )
        }

        return PermissionRequestResult(
            permissions: updated,
            status: "not_determined",
            prompted: true,
            needsSystemSettings: true,
            detail: "CoreAudio Process Tap probe started cleanly (OSStatus=0) with silence; waiting for macOS consent or active system audio playback to verify.",
            osStatus: 0
        )
    }

    private static func audioBufferListHasNonZeroSamples(
        _ bufferList: UnsafePointer<AudioBufferList>,
        isFloat32: Bool,
        isInt16: Bool
    ) -> Bool {
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: bufferList))
        for buf in list {
            guard let data = buf.mData, buf.mDataByteSize > 0 else { continue }
            let byteCount = Int(buf.mDataByteSize)
            if isFloat32 {
                let count = byteCount / MemoryLayout<Float>.size
                let ptr = data.assumingMemoryBound(to: Float.self)
                for i in 0..<count {
                    let v = ptr[i]
                    if v.isFinite && abs(v) > 1e-6 { return true }
                }
            } else if isInt16 {
                let count = byteCount / MemoryLayout<Int16>.size
                let ptr = data.assumingMemoryBound(to: Int16.self)
                for i in 0..<count where ptr[i] != 0 {
                    return true
                }
            } else {
                let ptr = data.assumingMemoryBound(to: UInt8.self)
                for i in 0..<byteCount where ptr[i] != 0 {
                    return true
                }
            }
        }
        return false
    }

    /// Enumerates raw CoreAudio process objects (zero TCC).
    public static func listCoreAudioProcesses() -> [CoreAudioProcessEntry] {
        var propertyAddress = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )

        var dataSize: UInt32 = 0
        let sizeStatus = AudioObjectGetPropertyDataSize(
            AudioObjectID(kAudioObjectSystemObject),
            &propertyAddress,
            0,
            nil,
            &dataSize
        )
        guard sizeStatus == noErr, dataSize > 0 else {
            return []
        }

        let count = Int(dataSize) / MemoryLayout<AudioObjectID>.size
        var objectIDs = Array<AudioObjectID>(repeating: 0, count: count)
        let dataStatus = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &propertyAddress,
            0,
            nil,
            &dataSize,
            &objectIDs
        )
        guard dataStatus == noErr else {
            return []
        }

        var entries: [CoreAudioProcessEntry] = []
        entries.reserveCapacity(objectIDs.count)

        for objectID in objectIDs {
            guard let pid = readPid(objectID: objectID), pid > 0 else { continue }
            let bundleId = readBundleID(objectID: objectID)
            let isInput = readBoolFlag(objectID: objectID, selector: kAudioProcessPropertyIsRunningInput)
            let isOutput = readBoolFlag(objectID: objectID, selector: kAudioProcessPropertyIsRunningOutput)
            entries.append(
                CoreAudioProcessEntry(
                    objectID: objectID,
                    pid: pid,
                    bundleId: bundleId,
                    isRunningInput: isInput,
                    isRunningOutput: isOutput
                )
            )
        }
        return entries
    }

    /// Combines CoreAudio process IO + CGWindowList geometry + NSRunningApplication/proc_bsdinfo (zero TCC).
    public static func listSources() -> [LiveSourceItem] {
        let audioEntries = listCoreAudioProcesses()

        var audioByPid: [Int32: (bundleId: String?, isInput: Bool, isOutput: Bool)] = [:]
        for entry in audioEntries {
            if let existing = audioByPid[entry.pid] {
                audioByPid[entry.pid] = (
                    bundleId: existing.bundleId ?? entry.bundleId,
                    isInput: existing.isInput || entry.isRunningInput,
                    isOutput: existing.isOutput || entry.isRunningOutput
                )
            } else {
                audioByPid[entry.pid] = (entry.bundleId, entry.isRunningInput, entry.isRunningOutput)
            }
        }

        let windowsByPid = collectOnScreenWindowsByPid()

        var allPids = Set<Int32>(audioByPid.keys)
        allPids.formUnion(windowsByPid.keys)

        let sortedPids = allPids.sorted()
        var results: [LiveSourceItem] = []
        results.reserveCapacity(sortedPids.count)

        for pid in sortedPids {
            let audio = audioByPid[pid]
            let win = windowsByPid[pid]
            let bsd = queryBsdInfo(pid: pid)
            let runningApp = NSRunningApplication(processIdentifier: pid)

            let appBundleId = nonEmpty(runningApp?.bundleIdentifier)
            let bundleId = nonEmpty(audio?.bundleId) ?? appBundleId

            let processName =
                nonEmpty(runningApp?.localizedName)
                ?? nonEmpty(win?.ownerName)
                ?? nonEmpty(bsd.name)
                ?? bundleId
                ?? "pid-\(pid)"

            let hasVisible = win?.hasAnyVisibleWindow ?? false
            let hasLarge = win?.hasLargeVisibleWindow ?? false
            let hasShareOverlay = win?.hasScreenShareOverlay ?? false
            let isCollapsedToolbar = (hasVisible && !hasLarge) || hasShareOverlay

            let visibleMainWindowCount = win?.visibleMainWindowCount ?? 0
            let largestWindowArea = win?.largestLayer0Area ?? 0

            results.append(
                LiveSourceItem(
                    pid: pid,
                    ppid: bsd.ppid,
                    bundleId: bundleId,
                    processName: processName,
                    windowId: win?.largestLayer0WindowId,
                    title: win?.largestLayer0Title,
                    width: win?.largestLayer0WindowId != nil ? win?.largestLayer0Width : nil,
                    height: win?.largestLayer0WindowId != nil ? win?.largestLayer0Height : nil,
                    visibleMainWindowCount: visibleMainWindowCount,
                    largestWindowArea: largestWindowArea,
                    isCollapsedToolbar: isCollapsedToolbar,
                    isRunningInput: audio?.isInput ?? false,
                    isRunningOutput: audio?.isOutput ?? false
                )
            )
        }

        return results
    }

    /// Resolves CoreAudio process AudioObjectIDs matching target PIDs, up to 10 levels of descendant PIDs, or bundle IDs.
    public static func resolveCoreAudioProcessObjectIDs(
        targetPids: [Int32],
        targetBundleIds: [String]
    ) -> [AudioObjectID] {
        let pidSet = Set(targetPids.filter { $0 > 0 })
        let bundleSet = Set(targetBundleIds.map { $0.lowercased() }.filter { !$0.isEmpty })
        let entries = listCoreAudioProcesses()

        var matched = Set<AudioObjectID>()
        for entry in entries {
            if pidSet.contains(entry.pid) {
                matched.insert(entry.objectID)
                continue
            }

            if !pidSet.isEmpty {
                var currentPid = entry.pid
                var visited: Set<Int32> = [currentPid]
                var matchedAncestor = false
                for _ in 0..<10 {
                    guard let parentPid = queryBsdInfo(pid: currentPid).ppid, parentPid > 1 else { break }
                    if pidSet.contains(parentPid) {
                        matchedAncestor = true
                        break
                    }
                    if !visited.insert(parentPid).inserted { break }
                    currentPid = parentPid
                }
                if matchedAncestor {
                    matched.insert(entry.objectID)
                    continue
                }
            }

            let entryBundle = nonEmpty(entry.bundleId) ?? nonEmpty(NSRunningApplication(processIdentifier: entry.pid)?.bundleIdentifier)
            if let b = entryBundle?.lowercased(), bundleSet.contains(b) {
                matched.insert(entry.objectID)
            }
        }
        return Array(matched).sorted()
    }

    /// Returns true if any external process (excluding the provided PIDs) currently has active CoreAudio output.
    public static func hasActiveExternalAudioOutput(excludingPids: [Int32]) -> Bool {
        let excluded = Set(excludingPids.filter { $0 > 0 })
        return listCoreAudioProcesses().contains { entry in
            entry.isRunningOutput && !excluded.contains(entry.pid)
        }
    }

    /// Resolves CoreAudio process AudioObjectIDs for a list of PIDs to exclude (e.g. own helper + Electron host).
    public static func resolveCoreAudioProcessObjectIDs(forPids pids: [Int32]) -> [AudioObjectID] {
        let pidSet = Set(pids.filter { $0 > 0 })
        guard !pidSet.isEmpty else { return [] }
        return listCoreAudioProcesses()
            .filter { pidSet.contains($0.pid) }
            .map { $0.objectID }
    }

    /// Queries the default system output audio device name and transport type for echo suppression metadata.
    public static func queryDefaultOutputDevice() -> OutputDeviceInfo {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else {
            return OutputDeviceInfo(name: "Unknown Output", transportType: "unknown")
        }

        let name = readDeviceName(deviceID: deviceID) ?? "Unknown Output"
        let transport = readDeviceTransportType(deviceID: deviceID, deviceName: name)
        return OutputDeviceInfo(name: name, transportType: transport)
    }

    /// Returns the default system output device UID string, if available.
    public static func queryDefaultOutputDeviceUID() -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else {
            return nil
        }

        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let uidStatus = withUnsafeMutablePointer(to: &cfStr) { ptr in
            AudioObjectGetPropertyData(deviceID, &uidAddr, 0, nil, &uidSize, ptr)
        }
        guard uidStatus == noErr, let value = cfStr else { return nil }
        return nonEmpty(value.takeRetainedValue() as String)
    }

    /// Returns true if the system currently has an active default input audio device.
    public static func hasDefaultInputDevice() -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        return status == noErr && deviceID != AudioDeviceID(kAudioObjectUnknown)
    }

    // MARK: - Private Helpers

    private static func collectOnScreenWindowsByPid() -> [Int32: WindowAggregate] {
        guard let rawList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return [:]
        }

        var map: [Int32: WindowAggregate] = [:]

        for info in rawList {
            guard let ownerPidNum = info[kCGWindowOwnerPID as String] as? NSNumber else { continue }
            let pid = ownerPidNum.int32Value
            guard pid > 0 else { continue }

            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0.01 { continue }

            guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict)
            else {
                continue
            }

            let width = Int(bounds.width.rounded())
            let height = Int(bounds.height.rounded())
            if width < 10 || height < 10 { continue }

            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            let windowId = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
            let ownerName = nonEmpty(info[kCGWindowOwnerName as String] as? String)
            let title = nonEmpty(info[kCGWindowName as String] as? String)

            // Skip compositor-owned system windows ("Window Server").
            if ownerName == "Window Server" { continue }

            // Exclude tiny menu-bar status extras (layer 24..25 at top bar) from visible toolbar detection.
            let isMenuBarStatusItem = layer >= 24 && layer <= 26 && width < 80 && height <= 42 && bounds.origin.y <= 45
            if isMenuBarStatusItem { continue }

            // Only consider normal windows (layer 0) and floating panels / toolbars (layer 1..1000).
            guard layer == 0 || (layer > 0 && layer <= 1000 && width >= 40 && height >= 20) else {
                continue
            }

            var agg = map[pid] ?? WindowAggregate()
            if agg.ownerName == nil {
                agg.ownerName = ownerName
            }

            agg.hasAnyVisibleWindow = true
            // Only normal layer-0 windows qualify as full meeting windows; floating overlays/borders
            // (layer > 0) must not mask collapsed screen-share toolbars.
            if layer == 0 && width >= 400 && height >= 200 {
                agg.hasLargeVisibleWindow = true
            }
            // Fullscreen / large screen-share border or annotation overlay (Tencent Meeting, Zoom, etc.)
            // signals active local screen sharing even when a launcher window stays open behind it.
            if layer > 0 && layer <= 1000 && width >= 800 && height >= 500 {
                agg.hasScreenShareOverlay = true
            }

            if layer == 0 {
                let area = width * height
                if width >= 200 && height >= 120 {
                    agg.visibleMainWindowCount += 1
                }
                if area > agg.largestLayer0Area {
                    agg.largestLayer0Area = area
                    agg.largestLayer0WindowId = windowId > 0 ? windowId : nil
                    agg.largestLayer0Width = width
                    agg.largestLayer0Height = height
                    agg.largestLayer0Title = title
                }
            }

            map[pid] = agg
        }

        return map
    }

    private static func queryBsdInfo(pid: Int32) -> (ppid: Int32?, name: String?) {
        var bsd = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        let res = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, size)
        guard res == size else {
            return (nil, nil)
        }

        let ppid: Int32? = bsd.pbi_ppid > 0 ? Int32(bsd.pbi_ppid) : nil

        let pbiName: String? = withUnsafeBytes(of: bsd.pbi_name) { raw in
            let bytes = raw.prefix { $0 != 0 }
            guard !bytes.isEmpty else { return nil }
            return String(decoding: bytes, as: UTF8.self)
        }
        let pbiComm: String? = withUnsafeBytes(of: bsd.pbi_comm) { raw in
            let bytes = raw.prefix { $0 != 0 }
            guard !bytes.isEmpty else { return nil }
            return String(decoding: bytes, as: UTF8.self)
        }

        return (ppid, nonEmpty(pbiName) ?? nonEmpty(pbiComm))
    }

    private static func readPid(objectID: AudioObjectID) -> Int32? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var pid: pid_t = 0
        var size = UInt32(MemoryLayout<pid_t>.size)
        let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, &pid)
        return status == noErr ? pid : nil
    }

    private static func readBundleID(objectID: AudioObjectID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfString: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &cfString) { ptr in
            AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, ptr)
        }
        guard status == noErr, let value = cfString else {
            return nil
        }
        return nonEmpty(value.takeRetainedValue() as String)
    }

    private static func readBoolFlag(objectID: AudioObjectID, selector: AudioObjectPropertySelector) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var flag: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(objectID, &address, 0, nil, &size, &flag)
        return status == noErr && flag != 0
    }

    private static func readDeviceName(deviceID: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfStr: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &cfStr) { ptr in
            AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, ptr)
        }
        guard status == noErr, let value = cfStr else { return nil }
        return nonEmpty(value.takeRetainedValue() as String)
    }

    private static func readDeviceTransportType(deviceID: AudioDeviceID, deviceName: String) -> String {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var transport: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &transport)
        let lowerName = deviceName.lowercased()

        if status == noErr {
            switch transport {
            case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE:
                return "bluetooth"
            case kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeAirPlay:
                return "virtual"
            case kAudioDeviceTransportTypeBuiltIn:
                if let dataSource = readOutputDataSource(deviceID: deviceID) {
                    // 'hdpn' = 0x6864706E (3.5mm headphones), 'ispk' = 0x6973706B (internal speakers)
                    if dataSource == 0x6864706E {
                        return "headphones"
                    }
                    if dataSource == 0x6973706B {
                        return "built_in_speaker"
                    }
                }
                if lowerName.contains("headphone") || lowerName.contains("earphone") || lowerName.contains("耳机") {
                    return "headphones"
                }
                return "built_in_speaker"
            default:
                break
            }
        }

        if lowerName.contains("airpods") || lowerName.contains("bluetooth") || lowerName.contains("蓝牙") {
            return "bluetooth"
        }
        if lowerName.contains("blackhole") || lowerName.contains("loopback") || lowerName.contains("virtual") || lowerName.contains("soundflower") {
            return "virtual"
        }
        if lowerName.contains("headphone") || lowerName.contains("headset") || lowerName.contains("earphone") || lowerName.contains("耳机") {
            return "headphones"
        }
        if lowerName.contains("speaker") || lowerName.contains("扬声器") {
            return "built_in_speaker"
        }
        return "unknown"
    }

    private static func readOutputDataSource(deviceID: AudioDeviceID) -> UInt32? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDataSource,
            mScope: kAudioDevicePropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        var source: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &source)
        return status == noErr ? source : nil
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
