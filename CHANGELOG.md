# Changelog

本文件记录 MeetMind 的版本迭代与重要修复。

## [0.1.2] - 2026-12-31

修复 `video_audio` 音视频录制在连续运行约 11 分钟后因 `MeetMindHelper` 栈溢出崩溃而断开的问题，并补齐异常退出诊断日志。

> **重要**：`v0.1.0` 和 `v0.1.1` 的 `MeetMindHelper` 二进制均受此问题影响，建议升级至 `v0.1.2`。

### Fixed
- **修复 `MeetMindHelper` 长会议录制约 11 分钟必现 `SIGBUS` 栈溢出崩溃**（`native/macos-helper/Sources/MeetMindHelper/MicCapture.swift`）：
  - 根因：Apple Swift `6.4.4` 对 `OSAllocatedUnfairLock<Optional<(@Sendable ([Int16]) -> Void)>>.withLock { $0 }` 生成了错误的 reabstraction 代码。在 `video_audio` 模式下，每次音频 tap 回调都会分配 3 个闭包包装对象、套上一层双向 thunk，并把套壳后的闭包回写覆盖回锁内槽位（`stp x8, x0, [x23, #0x10]`）。每层回调增加 80 字节栈帧并泄漏堆包装链，在 544 KB 线程栈上约 ~6,963 次回调（约 11 分钟）即触发 `EXC_BAD_ACCESS / SIGBUS`。
  - 修复：新增引用类型 `SamplesHandlerBox`，将可选闭包移出泛型 `OSAllocatedUnfairLock<State>`，改由无状态 `OSAllocatedUnfairLock()` 保护并在锁外调用回调；经 `nm -C` 与 `otool -tvV` 汇编验证，反向 thunk 与回写指令已彻底消除，栈与堆占用保持 O(1)。
  - 审计确认 `native/macos-helper/Sources/` 中其余 `OSAllocatedUnfairLock` 均不存储函数闭包。

### Added
- **补全 `MeetMindHelper` 异常退出与恢复日志**（`src/main/capture/recording-controller.ts`）：
  - 在 `sidecar.on('exit')` 的非主动关闭/重启分支写入 `logger.error('Capture', 'MeetMindHelper exited unexpectedly', ...)`，记录 `code`、`signal`、`error`、`activeMeetingId`、`activeCaptureMode` 与 `durationMs`。
  - 在 `handleUnexpectedHelperExitDuringRecording()` 的 `stale_lock` 恢复和 `track_scan` 兜底收尾路径写入 `logger.warn('Capture', ...)`，记录恢复状态与音视频轨情况，避免崩溃在 `meetmind.log` 中无迹可循。
- **新增回归测试**（`tests/capture-protocol.test.ts`）：
  - 新增 `logs unexpected MeetMindHelper exit and recovery outcome to DiagnosticLogger` 用例（全量 29 个测试文件 / 224 项用例全部通过）。

## [0.1.1] - 2026-12-31

修复部分 macOS 环境下（尤其是更新或重新编译后），「设置 → 通用与权限」显示系统权限已全部就绪，但开始录制钉钉/腾讯会议时仍报 `PERMISSION_DENIED_SCREEN` 并直接中止整场录制的问题。

### Fixed
- **自动降级不漏录**（`MeetMindHelper` & 主进程）：`video_audio` 启动或录制过程中遇到屏幕录制 TCC 拒绝时，只要系统音频或麦克风已授权，不再直接中止录制，而是自动平滑降级为仅音频（系统音频 + 麦克风）或仅麦克风继续录制；若音麦均未授权，仍中止而不连环弹窗。
- **修复权限状态误报**：以原生助手 `MeetMindHelper` 的屏幕录制状态为准，并新增运行时拒绝状态追踪与 ScreenCaptureKit 实测校验，解决 macOS 15+ 上 `CGPreflightScreenCaptureAccess()` 残留 `true` 导致的假“已就绪”。
- **设置页诊断与自动刷新**：打开设置或收到屏幕权限拒绝警告时自动刷新状态，区分「已拒绝」与「未授权」，展示重新授权引导与诊断详情。
- **统一 macOS ad-hoc 签名**：`scripts/ensure-dev-env.mjs` 与 `scripts/after-pack.mjs` 对非 Developer ID 构建的 `MeetMindHelper` 和外层 `MeetMind.app` 统一使用 `--identifier com.meetmind.desktop`。

## [0.1.0] - 2026-12-30

首个开源版本发布。

### Added
- 零 TCC 权限后台会议检测（腾讯会议、钉钉会议及嵌套 `DingMeeting.app`、飞书、企业微信、Zoom 及自定义规则）。
- Swift 6 原生双轨采集助手 `MeetMindHelper`（纯音频 `CoreAudio Process Tap` / 音视频 `ScreenCaptureKit` + fMP4 分片 + 防录屏迷你浮窗）。
- 无 Python 依赖的本地离线 ONNX 套件（`SenseVoice-Small`、`CAM++`、`Pyannote Seg 3.0`、`Silero VAD`）与云端 ASR 双模切换。
- 2 阶段 PPT 关键帧提取与去重（纯 LGPL FFmpeg），支持本地音视频导入。
- 三协议 LLM 路由与容灾链（15 家内置预设 + 自定义接口 + Map-Reduce 汇总 + 5 套纪要模板）。
- `SecretVault` 系统 `safeStorage` 加密存储、Prompt 数据围栏、`SafeMarkdown` 安全渲染与原视频自动留存清理。
