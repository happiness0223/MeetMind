# MeetMind Windows Capture Helper（Phase 4 Scaffold）

本目录提供与 macOS Swift 6 助手完全同构的 **JSON-Lines v1 `stdio` 协议** C# `.NET 8` 工程骨架，供 Phase 4 在 Windows x64 机器/CI 上完成原生实现与自包含发布。

## 构建与发布命令

```powershell
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o ../../resources/bin/win-x64
```

自包含发布后终端用户无需预装 `.NET 8` 运行时。

## Windows 10（Build 19045）与 Windows 11（Build 20348+）兼容矩阵

| 能力 | Win11 / Server 2022（`Build >= 20348`） | Win10 22H2（`Build 19045`） |
|---|---|---|
| 系统音频捕获 | `WASAPI Process Loopback`（`PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`） | 自动降级为标准设备回环 `AUDCLNT_STREAMFLAGS_LOOPBACK` |
| WGC 黄色录屏边框 | `GraphicsCaptureSession.IsBorderRequired = false`（需 `ApiInformation.IsPropertyPresent` 检查） | 跳过该属性避免 `E_NOINTERFACE` |
| 纯音频模式 | **不创建 WGC 会话**（零 GPU 开销、无黄框） | 同左 |
| 窗口最小化 | 检测 `IsIconic(hwnd)` 后自动切换 `CreateForMonitor` | 同左 |
| 视频封装 | Media Foundation H.264 `IMFSinkWriter`（fMP4，每 5s fragment） | 同左 |
| 浮窗防录屏 | `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`（Electron `setContentProtection(true)`） | Win10 2004+ 生效 |
| 会议检测 | `IAudioSessionManager2::GetSessionEnumerator`（`eCapture` + `eRender`）+ `EnumWindows` | 同左 |

## 优雅退出与防孤儿要求

- 严禁依赖 Windows `SIGINT` 停录（会直接终止进程导致 MP4/WAV 头未刷盘）。
- 必须响应 `stdin` 的 `{"v":1,"type":"stop_capture"}` 并返回 `finalized`。
- 监听 `stdin` EOF：当主进程异常退出时自动 flush `video.mp4`、`mic.wav`、`sys.wav` 与 `recording_manifest.json`。
