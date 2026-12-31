import Darwin
import Foundation

// Ignore SIGPIPE so closed stdout/stderr pipes never abruptly terminate before finalization flushes.
signal(SIGPIPE, SIG_IGN)

let io = ProtocolIO()
let controller = CaptureSessionController(io: io)
let permissionQueue = DispatchQueue(label: "com.meetmind.helper.permissions", qos: .userInitiated, attributes: .concurrent)
let osVersion = ProcessInfo.processInfo.operatingSystemVersionString

io.emit(
    .ready(
        osVersion: osVersion,
        processTapSupported: CaptureSessionController.supportsCoreAudioProcessTap()
    )
)

let decoder = JSONDecoder()

// Blocking stdin JSON-Lines loop.
// When Electron exits or crashes, readLine() returns nil (stdin EOF), guaranteeing
// graceful fMP4/WAV finalization and preventing orphaned zombie helpers (#7).
while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }

    guard let data = trimmed.data(using: .utf8),
          let command = try? decoder.decode(IncomingCommand.self, from: data),
          command.v == protocolVersion
    else {
        io.emit(.error(code: "INVALID_COMMAND", message: "Invalid JSON-Lines v1 command.", recoverable: true, reqId: nil))
        continue
    }

    switch command.type {
    case "ping":
        io.emit(
            .ready(
                osVersion: osVersion,
                processTapSupported: CaptureSessionController.supportsCoreAudioProcessTap(),
                reqId: command.reqId
            )
        )

    case "check_permissions":
        io.emit(.permissions(controller.checkPermissions(), reqId: command.reqId))

    case "request_permission":
        guard let kind = command.kind,
              kind == "microphone" || kind == "screenRecording" || kind == "systemAudio"
        else {
            io.emit(.error(
                code: "INVALID_COMMAND",
                message: "request_permission requires kind: microphone | screenRecording | systemAudio.",
                recoverable: true,
                reqId: command.reqId
            ))
            continue
        }
        let reqId = command.reqId
        permissionQueue.async {
            let result = ProcessProbe.requestPermission(
                kind: kind,
                verifyScreenCapture: { ScreenCaptureEngine.probeScreenCaptureAccess(timeoutSeconds: 5) }
            )
            io.emit(.permissions(
                result.permissions,
                reqId: reqId,
                status: result.status,
                prompted: result.prompted,
                needsSystemSettings: result.needsSystemSettings,
                detail: result.detail,
                osStatus: result.osStatus
            ))
        }

    case "list_sources":
        io.emit(.sources(ProcessProbe.listSources(), reqId: command.reqId))

    case "start_capture":
        controller.startCapture(command: command)

    case "switch_target":
        controller.switchTarget(command: command)

    case "switch_mode":
        controller.switchMode(command: command)

    case "stop_capture":
        controller.finalizeIfActive(reqId: command.reqId, reason: "stop_capture", emitIfIdle: true)

    case "abort_capture":
        controller.finalizeIfActive(reqId: command.reqId, reason: command.reason ?? "abort_capture", emitIfIdle: true)

    default:
        io.emit(.error(code: "INVALID_COMMAND", message: "Unknown command: \(command.type)", recoverable: true, reqId: command.reqId))
    }
}

// stdin EOF reached -> finalize only if a recording is still active (avoid spurious extra finalized events).
controller.finalizeIfActive(reqId: nil, reason: "stdin_eof", emitIfIdle: false)
