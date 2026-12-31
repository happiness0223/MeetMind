# Changelog

本文件记录 MeetMind 的版本迭代与重要修复。

## [0.1.4] - 2026-12-31

重构外部 API 模型拉取与选择交互体验：彻底消除 OpenRouter 等多模型提供商的列表截断，新增仿原生居中「选择模型」搜索多选弹窗，并将提供商下拉选择升级为防裁切可搜索浮层。

### Added
- **新增「选择模型」居中搜索多选弹窗**（`src/renderer/src/pages/settings/ModelPickerModal.tsx`、`src/shared/utils/model-picker.ts`、`src/renderer/src/styles/settings.css`）：
  - 在「新增提供商」与「编辑已有提供商」点击「获取可用模型」后，自动弹出居中多选弹窗（支持 `Esc` / 遮罩关闭与明暗双主题）。
  - 支持大小写不敏感、多关键词空格分词实时筛选（如 `free`、`gemma 31b`、`claude sonnet`）与一键清空。
  - 「全选 / 取消全选」仅作用于当前筛选切片，不冲掉筛选范围外已勾选模型；新增「仅看已选」快速核对与上下文窗口标签（如 `128K` / `200K`）。
  - 已有提供商点击「更新列表」自动同步增量添加与取消勾选移除；已拉取过模型时可直接点击「选择模型 (总数)」免重复请求重开弹窗。
- **升级提供商下拉选择器**（`src/renderer/src/components/ui/SelectMenu.tsx`、`src/renderer/src/styles/primitives.css`、`src/renderer/src/pages/settings/ModelsTab.tsx`）：
  - `SelectMenu` 迁移为 `document.body` Portal + `fixed` 视口自适应定位，不再被设置弹窗滚动容器裁切，空间不足自动上翻。
  - 新增 `searchable` 顶部快捷搜索与 `compactSublabel` 单行紧凑排版；第三方提供商按「国内直连 / 国际与聚合 / 本地免 Key」分组并按字母排序。

### Fixed
- **消除多模型提供商列表截断与元数据丢失**（`src/renderer/src/pages/settings/ModelsTab.tsx`、`src/main/llm/router.ts`）：
  - 移除前端 `.slice(0, 40)` 与 `.slice(0, 32)` 硬截断，保留完整 `DiscoveredModel`（`displayName`、`contextWindow`、`supportsVision`）元数据写入模型配置；为已选模型容器增加限高滚动。
  - 补齐 `GeminiNativeAdapter.listModels`（`nextPageToken`）与 `AnthropicNativeAdapter.listModels`（`has_more` + `last_id`）多页拉取循环，并在 OpenAI 兼容列表解析中自动识别 OpenRouter 的视觉能力字段。

### Tests
- 新增 `tests/model-picker.test.ts`（3 项），覆盖多词筛选、仅看已选与筛选切片内全选/取消全选隔离（全量 31 个测试文件 / 234 项用例全部通过，`tsc --noEmit` 与 `electron-vite build` 零错误）。

## [0.1.3] - 2026-12-31

完成代码审查高优先级工程加固：打通 Lite 版模型预签名重定向下载并固化全部本地模型 SHA-256 校验，消除 ONNX Worker / FFmpeg 导入 / `WavWriter` 并发与资源释放隐患，收紧 `storageRoot` 写边界并清理遗留安全死代码。

### Fixed
- **打通 Lite 版模型下载预签名重定向并补齐 SHA-256 完整性校验**（`src/main/asr/model-downloader.ts`、`src/shared/presets/local-models.ts`、`src/shared/types/asr.ts`、`src/main/security/keystore.ts`）：
  - 在 `validateProviderBaseUrl` / `validateProviderBaseUrlWithDns` 新增受控选项 `allowQuery`（默认 `false`），模型下载重定向校验显式开启 `allowQuery: true`，放行 GitHub Releases / CDN 预签名下载链接的 Query 参数，同时保留 `#fragment` 拦截与完整的 HTTPS / 私网 / 回环 / 云元数据 / DNS 重绑定 SSRF 防护。
  - 为 `silero_vad`、`sensevoice_small_int8`（含伴随文件 `tokens.txt`）、`pyannote_seg_3`、`campp_speaker_sv` 全部 4 个本地模型固化真实 SHA-256 摘要；将校验时机统一移至解包后并同步校验伴随文件，确保 raw `.onnx` 与 `.zip` 镜像均能校验通过且阻断篡改产物。
- **消除并发取消、子进程管道与退出挂起隐患**（`src/main/pipeline/local-asr-client.ts`、`src/main/pipeline/media-importer.ts`、`src/main/pipeline/ffmpeg-locator.ts`、`src/main/index.ts`）：
  - 重构 `LocalAsrWorkerClient` 为 FIFO 队列模型：取消排队中任务不再误杀正在执行的 ONNX `UtilityProcess`；当前运行任务被取消或超时时仅拒绝该任务，并立即重启新 Worker 继续消费后续排队任务。
  - 为本地音视频导入 `extractMono16kWav` / `prepareImportedVideoFile` 增加 `AbortSignal` 与分段超时保护（音频提取 15 分钟、视频封装 10 分钟），主进程在 `before-quit` 时主动中止所有进行中的导入任务。
  - `spawnFfmpeg` 未使用的 `stdout` 由 `'pipe'` 改为 `'ignore'`，避免长视频处理时子进程 stdout 缓冲区写满阻塞。
  - 为 `app.on('before-quit')` 增加 8 秒全局退出兜底超时，防止原生助手或后台任务异常挂起导致应用无法退出。
- **将 `WavWriter` 磁盘 I/O 移出实时音频锁，修复静默看门狗回调重入**（`native/macos-helper/Sources/MeetMindHelper/WavWriter.swift`、`ProcessTapCapture.swift`）：
  - `WavWriter` 所有 `Darwin.write` / `lseek` / `fsync` / `Darwin.close` 迁移至独立串行 `ioQueue`，`OSAllocatedUnfairLock` 仅保护内存状态并新增 16 MB 写缓冲背压上限；`finalize()` 通过 `ioQueue.sync` 安全排空刷盘。
  - `ProcessTapCapture` 静默看门狗超时后改在 `DispatchQueue.global(qos: .userInitiated)` 异步触发 `onError`，避免在 `lifecycleQueue` 内同步重入导致死锁。

### Security
- **收紧 `storageRoot` 修改边界并清理遗留死代码**（`src/main/index.ts`、`src/main/security/keystore.ts`、`src/main/capture/media-protocol.ts`）：
  - 从 `RecordingSettingsPatchSchema`（`APP_UPDATE_SETTINGS`）中移除 `storageRoot`，仅允许通过主进程原生目录选择器 `APP_SELECT_STORAGE_DIR` 修改存储根目录。
  - 删除易被误用的旧版 `validateBaseUrl` 及相关未引用辅助函数；将 `assertRealPathInside`（含未创建路径的祖先目录符号链接越界校验）统一收敛至 `keystore.ts` 并由 `media-protocol.ts` 复用导出。

### Tests
- 新增 `tests/local-asr-client.test.ts`（3 项），更新 `tests/keystore.test.ts`、`tests/model-downloader.test.ts`、`tests/media-importer.test.ts`，覆盖预签名重定向、SHA-256 篡改拦截、符号链接越界防护、Worker 队列取消隔离与导入取消信号（全量 30 个测试文件 / 231 项用例全部通过，`tsc --noEmit` 与 Swift 6 Release 编译零错误）。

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
