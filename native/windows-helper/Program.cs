using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace MeetMindHelper;

/// <summary>
/// Phase 4 scaffold implementing the identical JSON-Lines v1 stdio protocol as macOS Swift helper.
/// stdout: strictly UTF-8 '\n'-delimited JSON flushed immediately.
/// stderr: diagnostic logs only.
/// </summary>
public static class Program
{
    private const int ProtocolVersion = 1;
    private static readonly object StdoutLock = new();
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    public static int Main(string[] args)
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        // Runtime OS Build gate (#7 P0-6):
        // Win11 / Server 2022 (>= 20348) supports WASAPI Process Loopback and IsBorderRequired = false.
        // Win10 22H2 (19045) falls back to device loopback without throwing E_NOINTERFACE.
        var osBuild = Environment.OSVersion.Version.Build;
        var supportsModernCapture = osBuild >= 20348;

        Emit(new
        {
            v = ProtocolVersion,
            type = "ready",
            ts = UnixNowMs(),
            platform = "windows",
            osVersion = Environment.OSVersion.VersionString,
            capabilities = new
            {
                processTapAudioOnly = false,
                processLoopback = supportsModernCapture,
                borderlessWgc = supportsModernCapture
            }
        });

        if (!supportsModernCapture)
        {
            Emit(new
            {
                v = ProtocolVersion,
                type = "warning",
                ts = UnixNowMs(),
                code = "win10_device_loopback_fallback",
                message = $"OS Build {osBuild} < 20348: fallback to standard WASAPI device loopback."
            });
        }

        // Blocking stdin loop — EOF triggers graceful finalization (never rely on SIGINT on Windows).
        string? line;
        while ((line = Console.In.ReadLine()) is not null)
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0) continue;

            try
            {
                using var doc = JsonDocument.Parse(trimmed);
                var root = doc.RootElement;
                if (!root.TryGetProperty("v", out var vProp) || vProp.GetInt32() != ProtocolVersion ||
                    !root.TryGetProperty("type", out var typeProp))
                {
                    EmitError("INVALID_COMMAND", "Invalid JSON-Lines v1 envelope.", null);
                    continue;
                }

                var reqId = root.TryGetProperty("reqId", out var r) && r.ValueKind == JsonValueKind.String
                    ? r.GetString()
                    : null;
                var cmdType = typeProp.GetString();

                switch (cmdType)
                {
                    case "ping":
                        Emit(new
                        {
                            v = ProtocolVersion,
                            type = "ready",
                            ts = UnixNowMs(),
                            reqId,
                            platform = "windows",
                            osVersion = Environment.OSVersion.VersionString,
                            capabilities = new
                            {
                                processTapAudioOnly = false,
                                processLoopback = supportsModernCapture,
                                borderlessWgc = supportsModernCapture
                            }
                        });
                        break;

                    case "check_permissions":
                        Emit(new
                        {
                            v = ProtocolVersion,
                            type = "permissions",
                            ts = UnixNowMs(),
                            reqId,
                            permissions = new
                            {
                                microphone = "granted",
                                systemAudio = "granted",
                                screenRecording = "granted"
                            }
                        });
                        break;

                    case "list_sources":
                        // Phase 4: implement IAudioSessionManager2::GetSessionEnumerator + EnumWindows.
                        Emit(new { v = ProtocolVersion, type = "sources", ts = UnixNowMs(), reqId, sources = Array.Empty<object>() });
                        break;

                    case "start_capture":
                        LogError("Phase 4 stub: start WGC (video_audio only) + IMFSinkWriter fMP4 + WASAPI loopback.");
                        break;

                    case "switch_target":
                        LogError("Phase 4 stub: switch_target received (retarget WGC/monitor without closing IMFSinkWriter).");
                        break;

                    case "stop_capture":
                    case "abort_capture":
                        Emit(new
                        {
                            v = ProtocolVersion,
                            type = "finalized",
                            ts = UnixNowMs(),
                            reqId,
                            files = new { },
                            manifestPath = string.Empty,
                            durationMs = 0L,
                            warnings = new[] { "phase4_windows_stub_only" }
                        });
                        break;

                    default:
                        EmitError("INVALID_COMMAND", $"Unknown command: {cmdType}", reqId);
                        break;
                }
            }
            catch (JsonException ex)
            {
                EmitError("INVALID_COMMAND", $"Malformed JSON: {ex.Message}", null);
            }
        }

        LogError("stdin EOF received -> finalizing active session cleanly.");
        return 0;
    }

    private static void Emit(object payload)
    {
        var json = JsonSerializer.Serialize(payload, JsonOptions);
        lock (StdoutLock)
        {
            Console.Out.Write(json);
            Console.Out.Write('\n');
            Console.Out.Flush();
        }
    }

    private static void EmitError(string code, string message, string? reqId) =>
        Emit(new
        {
            v = ProtocolVersion,
            type = "error",
            ts = UnixNowMs(),
            reqId,
            code,
            message,
            recoverable = true
        });

    private static void LogError(string message) =>
        Console.Error.WriteLine($"[MeetMindHelper] {message}");

    private static long UnixNowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
}
