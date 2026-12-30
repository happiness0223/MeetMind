# MeetMind 技术架构规范（Audit-Refined v1.0）

> 本文档已完整合入 `#5`（LLM/安全/DB）、`#6`（ASR/分离/回声/关键帧）与 `#7`（采集/检测/HUD/桌面壳）三份独立审计的全部 P0/P1 修订项。

## 1. 产品目标与设计原则

- **零服务器、纯本地优先**：所有音视频、转写稿、关键帧、纪要版本与加密密钥均留在用户设备。
- **零 Python / Rust 运行时**：桌面端采用 Electron + React + TypeScript + SQLite（Node-API），原生采集通过轻量 Swift / C# Sidecar 进程隔离。
- **面向中国办公环境优化**：
  - 会议检测优先覆盖 **腾讯会议（P0）** 与 **钉钉会议（P1）**，兼顾飞书、企业微信、Zoom。
  - LLM 预设优先覆盖国内免费/主流模型与本地 Ollama / LM Studio，同时支持国际与完全自定义三协议接口。
  - 适配 Windows 10 22H2（Build 19045）企业环境与国内网络下载/镜像容灾。

---

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Electron["Electron Desktop App"]
    Renderer["Renderer (React 19, sandboxed)"]
    Preload["Preload (contextBridge, masked IPC)"]
    Main["Main Process (TS)"]
    DB[("SQLite (better-sqlite3 v13+, WAL)")]
    Vault["SecretVault (safeStorage fail-closed)"]
    Det["Detector State Machine"]
    Router["3-Protocol LLM Router + Fallback"]
    Queue["Pipeline Job Orchestrator"]
  end

  subgraph Sidecars["Isolated Worker Processes"]
    MacHelper["macOS Swift 6 Helper (stdio JSONL v1)"]
    WinHelper["Windows .NET 8 Helper (stdio JSONL v1)"]
    UtilityASR["utilityProcess (sherpa-onnx-node)"]
    FFmpeg["Bundled LGPL ffmpeg"]
  end

  Renderer <--> Preload <--> Main
  Main --> DB
  Main --> Vault
  Main --> Det
  Main --> Router
  Main --> Queue
  Main <--> MacHelper
  Main <--> WinHelper
  Queue <--> UtilityASR
  Queue <--> FFmpeg
```

### 2.1 运行时选型与 ABI 约束

| 层级 | 选型 | 关键约束 |
|---|---|---|
| 桌面壳 | Electron `^45.8.2`（内嵌 Node `24.x`） | `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 仅作为文档/CI 环境变量 |
| SQLite | `better-sqlite3 ^13.2.0`（Node-API 预编译） | 封装在 `DbAdapter` 后；外部化打包并 `asarUnpack: ["**/*.node"]`；规避 V8 ABI 失配与 `@electron/rebuild` |
| 构建与分发 | `electron-vite ^6.0.0` + `electron-builder ^26.18.0` | 原生 Sidecar、LGPL FFmpeg、`silero_vad.onnx` 置于 `extraResources`（禁止放入 `app.asar`） |
| macOS 采集助手 | SwiftPM `swift-tools-version: 6.0`，`.macOS(.v14)`，Swift 6 模式 | 热路径使用串行 `DispatchQueue` + `OSAllocatedUnfairLock`；禁止跨 actor 传递 `CMSampleBuffer` |
| Windows 采集助手 | C# `.NET 8`（`net8.0-windows10.0.22621.0`），单文件自包含 | 终端用户无需预装 .NET 运行时；运行时探测 OS Build 区分 Win11 / Win10 降级 |
| 本地语音引擎 | `sherpa-onnx-node`（Phase 2，短生命周期 `utilityProcess`） | 必须关闭 External Buffer（防 V8 Memory Cage 崩溃）；任务结束进程退出立刻回收 1–3GB RAM |
| 音视频后处理 | **LGPL-only** `ffmpeg`（`extraResources/bin/${os}-${arch}/`） | 严禁 bundling `ffmpeg-static` 或 Homebrew GPL 构建；macOS 最小化 `--disable-gpl --disable-nonfree --enable-libwebp --enable-libmp3lame --enable-libopus --enable-videotoolbox`；Windows 使用 BtbN `win64-lgpl` |

---

## 3. 零权限多 Bundle 会议检测与状态机

### 3.1 检测策略（零 TCC 权限）
- **禁止**在后台轮询中调用 `SCShareableContent`（会立即触发屏幕录制弹窗）。
- **禁止**在 macOS 依赖无屏幕录制权限时会被系统置空的 `kCGWindowName`。
- **macOS**：通过 CoreAudio `kAudioHardwarePropertyProcessObjectList` 轮询 `kAudioProcessPropertyPID`、`kAudioProcessPropertyBundleID`、`kAudioProcessPropertyIsRunningInput`、`kAudioProcessPropertyIsRunningOutput`，并融合窗口层级/尺寸几何信息（零 TCC 权限）。当屏幕录制权限已授予时，窗口标题仅作为可选增强信号。
- **Windows**：通过 `IAudioSessionManager2::GetSessionEnumerator`（`eCapture` + `eRender`）检测目标进程树活跃会话，配合 `EnumWindows`。

### 3.2 多 Bundle 预设矩阵（`bundle_or_process_json`）

| 会议应用 | 优先级 | macOS Bundle IDs | Windows 进程名（忽略大小写） |
|---|---|---|---|
| 腾讯会议 | P0 | `com.tencent.meeting`, `com.tencent.wemeet`, `com.tencent.voov` | `WeMeetApp.exe` |
| 钉钉会议 | P1 | `5ZSL2CJU2T.com.dingtalk.meeting`, `com.alibaba.DingTalkMac`, `5ZSL2CJU2T.com.dingtalk.meetingbuddy` | `DingTalk.exe`, `DingMeeting.exe` |
| 飞书 | P2 | `com.electron.lark`, `com.electron.lark.helper`, `com.bytedance.feishu` | `Feishu.exe`, `Lark.exe` |
| 企业微信 | P2 | `com.tencent.WeWorkMac` | `WXWork.exe` |
| Zoom | P2 | `us.zoom.xos` | `Zoom.exe`, `CptHost.exe` |

### 3.3 状态机规则
状态枚举：`IDLE` -> `DETECTING` -> `RECORDING`（或 `RECORDING_MANUAL`）-> `GRACE_WAIT` -> `FINALIZING` -> `IDLE`，另有 `COOLDOWN`（取消/丢弃后防止立即重触）。

关键不变式：
1. **不对称防抖**：检测到麦克风上行活跃或专用会议子进程（如 `DingMeeting`）启动时 `3–5s`；仅检测到下行音频时 `8s`（过滤 IM 提示音与语音消息）。
2. **绝不依据音量静音停录**：仅在 OS 音频 IO 会话关闭或会议进程退出时进入 `GRACE_WAIT`。
3. **自适应宽限期**：音频 IO 关闭默认 `25s`（容纳分组讨论室切换/弱网重连）；会议子进程正常退出缩短为 `4s`。
4. **屏幕共享工具栏保护**：窗口缩小为悬浮工具栏（`< 400×200`）且音频仍活跃时，发送 `switch_target` 回退全屏，不进入 `GRACE_WAIT`。
5. **取消冷却**：用户点击取消/丢弃后，至少抑制该会话 PID / `60s` 自动重触。
6. **系统休眠与手动覆盖**：`powerMonitor.on('suspend')` 立即执行 `stop_capture` 刷盘，`resume` 后保持 `IDLE`；手动录制模式（`RECORDING_MANUAL`）绕过自动停止。
7. **最小时长过滤**：短于 `minDurationMs`（默认 `30s`）的自动录制标记为 `discarded`。

---

## 4. 原生采集架构与 JSON-Lines v1 协议

### 4.1 平台采集策略
- **macOS 纯音频模式（macOS 14.2+）**：采用 `AudioHardwareCreateProcessTap` + `CATapDescription`（`NSAudioCaptureUsageDescription`），避开 `ScreenCaptureKit` 每月重复弹窗；若目标进程树静音或用户选择「录制全部系统音频」，支持回退至排除自身 PID 的全局 Tap。
- **macOS 音视频模式**：`ScreenCaptureKit` + `AVAssetWriter`（VideoToolbox H.264 `1920×1080` `10–15fps` `1.5–2.5Mbps`，`movieFragmentInterval = 5s` fMP4），禁止使用 `SCRecordingOutput`。固定 `SCStreamConfiguration` GPU 画布尺寸以支持窗口<->全屏无缝 `updateContentFilter`，并过滤非 `.complete` 帧。
- **麦克风与双轨同步**：严禁开启 `AVAudioEngine` `setVoiceProcessingEnabled(true)`（VPIO 会与会议软件自身 WebRTC 冲突且无法消除跨进程远端声）。监听 `AVAudioEngineConfigurationChange` 与默认输入设备变更，蓝牙 HFP/SCO 切换后热重建 Tap 并以单调时钟零填充空白间隙。
- **Windows**：运行时判断 `Environment.OSVersion.Version.Build >= 20348`：Win11 启用 `WASAPI Process Loopback`（`INCLUDE_TARGET_PROCESS_TREE`）与无边框 `IsBorderRequired = false`；Win10 19045 自动降级为默认设备 `AUDCLNT_STREAMFLAGS_LOOPBACK` 且跳过无边框属性。最小化窗口（`IsIconic`）自动切换 `CreateForMonitor`。纯音频模式不创建 WGC 会话。
- **浮窗防录屏（HUD）**：保持 `setContentProtection(true)`（Windows WGC 生效），并在 macOS 15–27 上向 Swift Sidecar 传 `excludeOwnPid` 将自身窗口从 `video.mp4` 排除，同时提供「一键隐藏到菜单栏」以应对第三方 macOS 共享全屏。

### 4.2 JSON-Lines v1 `stdio` 协议
- **流严格分离**：`stdout` 仅输出 UTF-8 `\n` 分隔的 JSON 对象并逐行显式 flush（禁止依赖管道模式下块缓冲的 `print`）；日志统一输出到 `stderr`。
- **上行命令（Electron -> Helper）**：`ping`, `check_permissions`, `list_sources`, `start_capture`, `switch_target`, `stop_capture`, `abort_capture`。
- **下行事件（Helper -> Electron）**：`ready`, `heartbeat`（每 2s：`durationMs`, `videoFrames`, `droppedFrames`, `micRmsDb`, `sysRmsDb`, `micDriftMs`, `diskFreeMb`, `currentSource`）, `target_changed`, `warning`, `error`（结构化错误码）, `finalized`。
- **优雅退出与防孤儿**：跨平台统一通过 `stdin` 发送 `stop_capture` 并等待最多 10s 返回 `finalized`；Helper 必须监听 `stdin` EOF——若主进程崩溃则自动 flush fMP4/WAV 与清单并退出。启动时写 `session.lock.json`，完成删除；Electron 启动扫描残留锁文件执行 WAV 头修复与 fMP4 探测，标记 `interrupted_recovered`。

### 4.3 `recording_manifest.json` 同步与回声元数据
```json
{
  "schemaVersion": 1,
  "t0MonotonicNs": "123456789000",
  "startedAtUnixMs": 1766829500000,
  "outputDevice": { "name": "MacBook Pro Speakers", "transportType": "built_in_speaker" },
  "tracks": {
    "mic": { "relPath": "mic.wav", "firstFrameOffsetMs": 12, "sampleRate": 16000, "channels": 1, "codec": "pcm_s16le", "driftCheckpoints": [] },
    "sys": { "relPath": "sys.wav", "firstFrameOffsetMs": 0, "sampleRate": 16000, "channels": 1, "codec": "pcm_s16le", "driftCheckpoints": [] },
    "video": { "relPath": "video.mp4", "firstFrameOffsetMs": 45, "codec": "h264", "driftCheckpoints": [] }
  },
  "warnings": []
}
```

---

## 5. 音频后处理、ASR、声纹与关键帧流水线

执行顺序：`media_finalize` -> `keyframe_extract`（可并行）-> `diarize_merge`（对 `sys.wav` 优先执行）-> `asr` -> `summarize`。每阶段支持 `checkpoint_json` 断点续传与单事务幂等落库。

### 5.1 三层外放回声抑制（`sys.wav` -> `mic.wav`）
1. **Layer 1（信号级，可插拔 DSP 接口）**：利用 `recording_manifest.json` 对齐时钟漂移后，每 30–60s 用窗口化 GCC-PHAT 估计捕获延迟 `Δt ∈ [-50ms, +150ms]`；在 `sys` 活跃且相关系数 `ρ > 0.45`、近远端能量比低于阈值时抑制 `mic` 帧（保留双讲），v1.1 可无缝替换为离线 NLMS / AEC3。
2. **Layer 2（转写后去重）**：对与 `sys` 片段在 `[-500ms, +800ms]` 内重叠的 `mic` 片段，若归一化 CJK/Token 相似度 `>= 0.65`，设置 `is_echo_suppressed = 1`（软隐藏保留调试能力）。
3. **Layer 3（设备元数据）**：依据 `outputDevice.transportType === 'built_in_speaker'` 自动开启「过滤外放回声」，用户可按会议覆盖。

### 5.2 能力感知 ASR（本地 + 云端）
- **本地引擎**：`sherpa-onnx-node` + `SenseVoice-Small` int8（~239MB）+ 内置 `silero_vad.onnx`（~2MB MIT）。VAD 单段上限 `20–25s`（`28s` 硬切），强制 `use_itn=1`，剥离 `<|...|>` 标签并丢弃纯非语音事件。ONNX 线程限制 `min(4, max(2, cpus - 2))`。
- **云端引擎**：统一转码为 **16kHz mono MP3 48kbps**（`~0.36MB/min`，`< 24MB` 预检），依据能力标识路由：
  - `supportsVerboseTimestamps: true`（如 Groq / OpenAI Whisper）：按静音切 `3–5 min` 宏切片，请求 `verbose_json`，过滤幻觉（`no_speech_prob > 0.8`）并附带简体中文提示词。
  - `supportsVerboseTimestamps: false`（如 SiliconFlow `SenseVoiceSmall`、`gpt-4o-transcribe`、未知自定义接口）：依赖本地 Silero VAD 与分离轮次切为 `5–25s` 短段，由本地边界提供精确 `[start_ms, end_ms]`。
- **模型下载中心**：仅下载数据权重（`.onnx`/`.txt`/`.zip`，禁用 `.tar.bz2`）。镜像优先级：自托管 ModelScope 主源 -> `hf-mirror.com` -> GitHub Releases；强制 SHA-256 校验、HTTP `Range` 续传、2.5× 空闲空间检查、zip-slip 防护、`.staging -> final` 原子重命名。

### 5.3 说话人分离顺序与重命名不变式
- **本地/无时间戳云端**：先在 `sys.wav` 运行 `pyannote-segmentation-3-0` + `CAM++` 分离 -> 合并 `<300ms` 间隔 -> 丢弃 `<300ms` 碎段 -> 长段 `>25s` 再切 -> 送入 ASR。
- **说话人重命名与合并**：`transcript_segments` 永远绑定不变的 `speaker_id`；重命名修改 `speakers.display_name`，合并设置 `speakers.merged_into_speaker_key`，同事务递增 `meetings.speaker_revision`。当 `latestSummary.speaker_revision_snapshot < meeting.speaker_revision` 时 UI 提示纪要可重新生成。

### 5.4 两阶段关键帧提取（零 `sharp`/`canvas` 依赖）
- **Stage 1（候选与去重，纯 TS）**：FFmpeg `-vf "fps=0.5,scale=64:64:flags=fast_bilinear" -f rawvideo -pix_fmt gray pipe:1`（`-nostats -progress pipe:3`）。纯 TS 计算 **4×4 分块变化比例**（`>= 25%` 分块变化，忽略角落头像 PiP 与弹窗）+ **64-bit dHash** + **稳定防抖**（连续 2 帧汉明距离 `<= 4`）+ 最小间隔 `5s` + 全局去重（汉明距离 `<= 8`）。
- **Stage 2（渲染）**：仅对胜出时间戳执行 `-ss <ts> -frames:v 1 -vf "scale='min(1280,iw)':-2" -c:v libwebp -quality 78` 生成本地 UI 展示图；送入 VLM 时转码为 `1280px JPEG (q=80)`，默认上限 `12–16` 张（按停留时长 + 新颖度排序，支持用户勾选/置顶），每张附 `[Keyframe #k @ MM:SS]` 锚点。

---

## 6. 安全架构

1. **`SecretVault` / `safeStorage` fail-closed**：仅在 `app.whenReady()` 后调用；校验 `isEncryptionAvailable() && getSelectedStorageBackend?.() !== 'basic_text'`；不可用时仅存内存并弹窗告警，绝不落明文。解密失败按 provider 标记 `key_unreadable`。
2. **自定义 Header 整体加密**：`custom_headers_enc` 为 `safeStorage` 加密后的 JSON Blob；`custom_headers_meta_json` 仅存键名、敏感标记与脱敏值；剔除 `Host`/`Content-Length`/`Transfer-Encoding`。
3. **IPC 隔离与脱敏**：所有窗口启用 `contextIsolation: true, nodeIntegration: false, sandbox: true`。主进程只向渲染层返回 `hasApiKey` 与 `apiKeyMasked`；更新语义为 `undefined`=保留、`null`=清空、`string`=覆写。日志、`error_message` 与 `fallback_trace_json` 自动脱敏 `Bearer`/`x-api-key`/`x-goog-api-key`/`?key=`。
4. **SSRF 与重定向防护**：保存及请求前均校验 `base_url`：远程仅允许 `https:`；`http:` 仅允许 loopback 或显式开启 `allow_insecure_lan_http` 的私网段；拦截 `file:`/`data:`/`169.254/16`/`fe80::/10`/`0.0.0.0`/内嵌凭证/查询与 fragment；所有 LLM `fetch` 强制 `redirect: 'error'`。
5. **Prompt 注入与 XSS**：转写内容严格包裹在 `<meeting_transcript>...</meeting_transcript>` 数据围栏内，System 指令声明围栏内均为数据；Markdown 渲染使用 `react-markdown` 且禁用 `rehype-raw`，限制 `https:/http:/mailto:` 链接协议；主窗口严格 CSP 与 `setWindowOpenHandler` 默认拒绝。
6. **路径安全与存储留存**：默认录音目录为 `app.getPath('userData')/meetings`（避免触发 macOS Documents TCC）；导出必须经主进程 `dialog.showSaveDialog` 并消毒文件名（过滤分隔符/控制符/前导点/Windows 保留名/120 字符限制）；自动清理视频前校验 `keep_video_forever === 0` 且无活跃任务，先 `unlink` 成功（或 `ENOENT`）再更新数据库。低磁盘阈值：`<2GB` 告警、`<1GB` 降级纯音频、`<300MB` 优雅停录。

---

## 7. 三协议 LLM 路由、Fallback Chain 与中文 Map-Reduce

### 7.1 协议不变式与 URL 归一化
- 仅在用户填写裸域名（`pathname === '/'`）时建议追加 `/v1`，兼容 BigModel `/api/paas/v4`、Ark `/api/v3`、DashScope `/compatible-mode/v1`、Groq `/openai/v1`，UI 实时展示最终请求地址。
- `openai_compatible`：忽略 `reasoning_content`/`reasoning`，剥离 `<think>...</think>`（含未闭合截断标签）；兼容 `max_tokens` vs `max_completion_tokens`；讯飞星火检测 HTTP-200 `body.code !== 0`。
- `gemini_native`：使用 `x-goog-api-key` 请求头（禁止 `?key=`）；顶层 `systemInstruction`；过滤 `part.thought === true`；映射 `SAFETY`/`RECITATION` -> `content_filtered`。
- `anthropic_native`：`x-api-key` + `anthropic-version: 2023-06-01`；强制整数 `max_tokens`；过滤 `type: 'thinking'`；暴露 `stop_reason === 'max_tokens'` 截断标记。

### 7.2 Fallback Chain 与熔断
- 粒度为 `(providerId, modelId)`。
- **重试 1–2 次再切换**：瞬态 `429`（`Retry-After <= 15s`）、`5xx/529`、网络重置/超时。
- **立即切换**：`401/403`、`402`/额度耗尽 `429`、`404`、HTTP-200 业务错误、`content_filtered`。
- **上下文溢出（`400/413`）**：重算 Map-Reduce 切片策略或切向更大窗口候选，禁止盲目向更小窗口重放超长请求。
- **不支持视觉（`400/415/422`）**：剥离图片与视觉指令，重试/降级并记录 `vision_requested=1, vision_used=0`。
- **熔断与超时**：连续 3 次瞬态故障冷却 `60s`；`401/402/404` 冷却 `10m`（修改配置或测通立即复位）。两段超时 `AbortSignal.any([jobSignal, timeoutSignal])`（远程 TTFB `45s` / 本地 `120s`）。流式输出若首字后中断并切换备选模型，发 `stream_reset` 通知 UI 清空残片。

### 7.3 中文 Token 估算与 Map-Reduce
- `estimateTokens(text) = ceil(cjkChars * 1.35 + asciiChars * 0.30 + otherChars * 1.5)`，关键帧按 `1200 tok/张` 计。
- 可用输入预算 = `contextWindow - reservedOutput - systemTokens - imageBudget - 15% safetyMargin`。
- 合并 `<2s` 同说话人相邻发言 -> 按轮次边界切分 -> 附 2–3 轮 `<context_overlap_only>` 重叠上下文（`<= min(300 tok, 10%)`）-> 递归树状 Reduce（最大深度 3）。每个 Map 块独立走 Fallback Chain 并持久化至 `pipeline_jobs.checkpoint_json`。

---

## 8. SQLite Schema 摘要

完整建表脚本见 [`src/main/db/schema.sql`](../src/main/db/schema.sql)。核心表：
- `schema_migrations`, `app_settings`
- `meetings`（含 `status`、`speaker_revision`、`keep_video_forever`、`manifest_rel_path`、`echo_suppression_enabled`）
- `speakers`（含 `merged_into_speaker_key`）
- `transcript_segments`（含 `is_echo_suppressed`，保留预留 FTS5 `trigram` 迁移说明）
- `keyframes`（含 `dhash`、`block_change_ratio`、`dwell_ms`、`is_pinned`）
- `prompt_templates`（5 个内置中文模板）
- `llm_providers`（含 `api_key_enc`、`key_status`、`custom_headers_enc`、`custom_headers_meta_json`、`allow_insecure_lan_http`）
- `llm_models`（含 `param_profile_json`）与 `fallback_chain_entries`
- `summary_versions`（追加不可变，`ON DELETE SET NULL` + 快照字段、`speaker_revision_snapshot`、`fallback_trace_json`）
- `detection_rules`（`bundle_or_process_json` 数组）
- `pipeline_jobs`（`checkpoint_json`、租约字段、启动崩溃恢复 `RUNNING -> PENDING` 或 `CRASH_RECOVERY_LIMIT`）

---

## 9. 分阶段路线图

- **Phase 0（当前脚手架）**：审计汇总、类型契约、预设目录、安全层、状态机、LLM 路由骨架、SQLite Schema + 崩溃恢复、Swift 6 可编译采集助手骨架、C# `.NET 8` 骨架、React 5 视图 + HUD 界面、全套单元测试。
- **Phase 1（macOS 采集与检测闭环）**：腾讯会议 P0 / 钉钉 P1 真实检测、CoreAudio Process Tap 纯音频、ScreenCaptureKit + `AVAssetWriter` fMP4、Sidecar 守护与故障恢复测试。
- **Phase 2（转写、回声与关键帧）**：`sherpa-onnx-node` `utilityProcess`、LGPL FFmpeg、模型下载中心、GCC-PHAT 回声抑制、两阶段关键帧全链路。
- **Phase 3（AI 纪要与工作台）**：完整 IPC 持久化、三协议 SSE 流式渲染、`Fetch Models`、JPEG 关键帧 VLM 摘要、安全导出。
- **Phase 4（Windows 适配与发布）**：`.NET 8` Win11/Win10 双路径实现、双平台代码签名/公证、自动更新与 FTS5 `trigram` 搜索。
