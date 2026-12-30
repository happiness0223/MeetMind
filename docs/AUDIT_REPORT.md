# MeetMind 架构审计汇总报告（Consolidated Audit Report）

本报告合并了针对 MeetMind 初始方案的三项独立技术审计：
- **#5 `llm-auditor`**：安全（`safeStorage`/SSRF/Prompt 注入）、三协议 LLM 路由、预设目录、Fallback Chain、中文 Map-Reduce 与 SQLite Schema。
- **#6 `pipeline-auditor`**：ASR（本地 `sherpa-onnx` + 云端）、双轨说话人分离、外放回声抑制、时钟漂移、FFmpeg 授权与关键帧提取。
- **#7 `capture-auditor`**：桌面壳、零权限会议检测、腾讯会议/钉钉多 Bundle 识别、macOS TCC/CoreAudio Process Tap、Windows 10 兼容性、HUD、构建打包与 JSON-Lines v1 协议。

## 1. 审计结论总览

| 审计编号 | 负责模块 | 结论 | 阻断项（BLOCK） | 关键修订数 |
|---|---|---|---|---|
| #5 | LLM 路由、安全与数据库 | `APPROVE_WITH_CHANGES` | 无 | P0 安全/协议/Fallback/Token 共 10+ 项，P1 共 5 项 |
| #6 | ASR、分离、回声与关键帧 | `APPROVE_WITH_CHANGES` | 无 | P0 共 5 项，P1 共 4 项 |
| #7 | 采集、检测、HUD 与桌面壳 | `APPROVE_WITH_CHANGES` | 无 | P0 共 6 项，P1 共 1 组（状态机 + 留存策略） |

**总体结论**：无栈级阻断项。纯本地 Electron + React + TypeScript + SQLite（Node-API）+ 原生 Swift/C# Sidecar + `sherpa-onnx-node` + LGPL FFmpeg 架构完全可行，无需引入 Python 或 Rust 运行时。

---

## 2. 跨审计对齐决策

| 冲突/交叉点 | 涉及审计 | 最终采纳方案 |
|---|---|---|
| `detection_rules` 匹配字段 | #5 vs #7 | 从单字符串 `bundle_or_process` 升级为 JSON 数组 `bundle_or_process_json`（TS：`bundleOrProcessList: string[]`），Windows 忽略大小写匹配 |
| `transcript_segments` 说话人与回声 | #5 vs #6 | 保留 `speaker_id` 外键关联 `speakers`（不直接修改 `raw_text`）；新增 `speakers.merged_into_speaker_key` 支持一键合并误分裂声纹；新增 `transcript_segments.is_echo_suppressed` 软隐藏回声重复段 |
| `meetings` 状态与留存 | #5 vs #6 vs #7 | 增加 `interrupted_recovered` 状态、`keep_video_forever` 置顶保护、`manifest_rel_path`、`echo_suppression_enabled`、`speaker_revision` |
| `recording_manifest.json` 同步契约 | #6 vs #7 | 共享单调时钟 `t0MonotonicNs`、各轨首帧偏移、每 30s 漂移采样点与输出设备类型（外放/耳机/蓝牙/虚拟） |
| 关键帧图片格式（UI vs VLM） | #5 vs #6 | 本地展示与持久化存储使用 `1280px WebP (q=78)`；发送给 VLM 时转码为 `1280px JPEG (q=80)`（规避国内及 OpenAI 兼容网关拒绝 `image/webp`） |

---

## 3. 逐项 P0/P1 问题与脚手架落地映射

### 3.1 来自 #5（`llm-auditor`）

| 级别 | 发现项 | 脚手架落地点 |
|---|---|---|
| P0 | `safeStorage` 必须 fail-closed：检查 `isEncryptionAvailable()` 且 backend `!== 'basic_text'`，禁用明文落盘；按 provider 捕获解密异常标为 `key_unreadable` | `src/main/security/keystore.ts`（`SecretVault` 抽象 + 内存降级与告警） |
| P0 | 自定义 Header 也可能含密钥，需整块加密 `custom_headers_enc`，元数据仅存键名与脱敏标记，并过滤逐跳头 | `src/main/db/schema.sql`、`src/main/security/keystore.ts` |
| P0 | Renderer IPC 严格隔离：禁止透传明文密钥/Header，支持 `undefined`（保留）/ `null`（清空）/ `string`（覆盖）；日志与 trace 脱敏 | `src/preload/index.ts`、`src/main/index.ts`、`src/main/security/keystore.ts` |
| P0 | SSRF 防护与 `redirect: 'error'`：`https:` 远程、`http:` 仅 loopback 或显式 `allow_insecure_lan_http` 的私网段；拦截 `file:`/`data:`/`169.254/16`/`fe80::/10`/`0.0.0.0`/内嵌账密/查询串 | `src/main/security/keystore.ts`、`src/main/llm/router.ts` |
| P0 | 移除已退役/易失效硬编码模型 ID（`gemini-2.0-flash`、`gemini-2.5-flash`、`moonshot-v1-128k`、`glm-4.5-flash`）；修正 SiliconFlow 组织前缀、Ark `/api/v3` + `ep-`、星火 Lite `APIPassword` 与 HTTP-200 错误码、MiniMax CN/Global 隔离 | `src/shared/presets/llm-providers.ts`、`src/main/llm/router.ts` |
| P0 | URL 归一化不得盲目追加 `/v1`（兼容 BigModel `/api/paas/v4`、Ark `/api/v3`、DashScope `/compatible-mode/v1`、Groq `/openai/v1`） | `src/main/llm/router.ts`（`normalizeBaseUrl`） |
| P0 | 三协议不变式：OpenAI 剥离 `reasoning_content` 与 `<think>`（含未闭合）；Gemini 用 `x-goog-api-key` 头、过滤 `part.thought`；Anthropic 用 `x-api-key` + `anthropic-version`、过滤 `thinking` 块 | `src/main/llm/router.ts` |
| P0 | Fallback Chain 粒度为 `(providerId, modelId)`，含完整错误分类矩阵、两段超时（`AbortSignal.any`）、流式 `stream_reset` 事件、内存熔断器与视觉->纯文本降级（记录 `vision_requested`/`vision_used`） | `src/main/llm/router.ts`、`src/shared/types/llm.ts` |
| P0 | 修复中文 Token 估算（禁止 `len / 4`），按 `ceil(cjk*1.35 + ascii*0.30 + other*1.5)` + 图片预算 + 15% 安全余量；切换更小备份模型时重算策略 | `src/main/llm/router.ts` |
| P1 | Prompt 注入与 Markdown XSS 防御：`<meeting_transcript>` 数据围栏、`react-markdown` 不启 `rehype-raw`、URL 协议白名单、严格 CSP、`setWindowOpenHandler` 默认拒绝 | `src/shared/presets/prompt-templates.ts`、`src/renderer/src/components/SafeMarkdown.tsx`、`src/renderer/index.html`、`src/main/index.ts` |
| P1 | 导出路径穿越防护与目录包含校验（Windows 保留名、路径分隔符、120 字符限制） | `src/main/security/keystore.ts` |
| P1 | 相邻同说话人合并（<2s）、重叠上下文 `<context_overlap_only>`、递归树状 Reduce（上限 3 层）、每块 Checkpoint 断点续传、7B/9B 模型禁用脆性严格 JSON Schema | `src/main/llm/router.ts`、`src/main/db/schema.sql` |

### 3.2 来自 #6（`pipeline-auditor`）

| 级别 | 发现项 | 脚手架落地点 |
|---|---|---|
| P0 | 云端 ASR 能力驱动切片：SiliconFlow `SenseVoiceSmall` 与 `gpt-4o-transcribe` 无时间戳，必须按 5–25s 话语切片；Groq/OpenAI Whisper 支持 `verbose_json`，可 3–5 min 宏切片；`silero_vad.onnx`（~2MB MIT）随安装包内置 | `src/shared/types/asr.ts`、`electron-builder.yml`、`docs/ARCHITECTURE.md` |
| P0 | 三层外放回声抑制：Layer 1 离线 GCC-PHAT 延迟估计 + 相关性抑制接口；Layer 2 转写后文本去重（`is_echo_suppressed = 1` 软标记）；Layer 3 清单记录外放/耳机状态并提供开关 | `src/main/pipeline/orchestrator.ts`、`src/main/db/schema.sql`、`src/shared/types/capture-protocol.ts` |
| P0 | 音轨时钟漂移对齐契约（`recording_manifest.json` 含 `t0MonotonicNs`、首帧偏移、采样点） | `src/shared/types/capture-protocol.ts`、`native/macos-helper/` |
| P0 | `sys.wav` 先做说话人分离再做本地/无时间戳云端 ASR；声纹键永不修改，支持 `display_name` 重命名与 `merged_into_speaker_key` 合并，并递增 `speaker_revision` | `src/main/db/schema.sql`、`src/main/db/index.ts`、`src/main/pipeline/orchestrator.ts` |
| P0 | 规避 FFmpeg GPL 授权陷阱：严禁捆绑 `ffmpeg-static` 或默认 Homebrew FFmpeg；发布包采用 LGPL-only 二进制 | `docs/ARCHITECTURE.md`、`electron-builder.yml` |
| P1 | SenseVoice-Small VAD 20–25s 上限（28s 硬切）、强制 `use_itn=1`、清理 `<\|...\|>` 残余标签 | `docs/ARCHITECTURE.md`、`src/shared/types/asr.ts` |
| P1 | 云端 ASR 转码 16kHz mono MP3 48kbps（<24MB 预检）、`Retry-After` 退避与 SQLite 分片续传 | `src/shared/types/asr.ts`、`docs/ARCHITECTURE.md` |
| P1 | 国内模型下载中心：运行时随签名包分发，仅按需下载 `.onnx`/`.txt`（不用 `.tar.bz2`），SHA-256、Range 续传、2.5× 磁盘预检、zip-slip 防护与原子 rename | `docs/ARCHITECTURE.md`、`src/shared/types/asr.ts` |
| P1 | 2 阶段关键帧提取：FFmpeg `fps=0.5,scale=64:64` 灰度裸流管道 -> 纯 TS 4×4 分块变化 + 64-bit dHash + 稳定防抖 + 全局去重 -> 胜出帧转 WebP；VLM 调用转 JPEG（上限 12–16 张） | `src/main/pipeline/orchestrator.ts`（已实现纯 TS dHash/分块/防抖核心函数并配单测） |

### 3.3 来自 #7（`capture-auditor`）

| 级别 | 发现项 | 脚手架落地点 |
|---|---|---|
| P0-1 | 钉钉（P1）实测运行于嵌套 Bundle `5ZSL2CJU2T.com.dingtalk.meeting`（`DingMeeting.app`），非 `com.alibaba.DingTalkMac`；检测规则改为数组 + 进程树匹配 | `src/shared/presets/detection-rules.ts`、`src/main/db/schema.sql` |
| P0-2 | 零权限自动检测：禁止后台轮询调用 `SCShareableContent` 或依赖 macOS 无权限被剥离的 `kCGWindowName`；采用 CoreAudio `kAudioHardwarePropertyProcessObjectList` + 窗口几何结构融合 | 已演进落地：`native/macos-helper/Sources/MeetMindHelper/ProcessProbe.swift`、`docs/ARCHITECTURE.md`（原 `CaptureStubs.swift` 已拆分重构） |
| P0-3 | macOS 纯音频模式必须用 `CoreAudio Process Tap`（`AudioHardwareCreateProcessTap` + `CATapDescription`），避免 ScreenCaptureKit 每月重复授权弹窗 | 已演进落地：`native/macos-helper/Sources/MeetMindHelper/ProcessTapCapture.swift`、`native/macos-helper/Info.plist`（原 `CaptureStubs.swift` 已拆分重构） |
| P0-4 | HUD `setContentProtection(true)` 在 macOS 15–27 SCK 下失效：保留 API 保护 Windows WGC，同时在 macOS 传 `excludeOwnPid` 排除自身录制，并提供一键隐藏至菜单栏 | `src/main/index.ts`、`src/renderer/src/components/HudView.tsx`、`src/shared/types/capture-protocol.ts` |
| P0-5 | 双轨时钟锚定、蓝牙 HFP/SCO 路由变更恢复、禁用 `AVAudioEngine` VPIO、固定 `1920×1080` GPU 画布防中途缩放、使用 `AVAssetWriter` fMP4（每 5s fragment，禁用 `SCRecordingOutput`） | 已演进落地：`native/macos-helper/Sources/MeetMindHelper/{CaptureSessionController,ScreenCaptureEngine,MicCapture,WavWriter,AudioResampler}.swift`、`docs/ARCHITECTURE.md` |
| P0-6 | Windows 10（Build 19045）兼容降级：Build `>= 20348` 用 Process Loopback + 无黄框；`< 20348` 自动降级 Device Loopback；纯音频不建 WGC；最小化切显示器 | `native/windows-helper/README.md`、`native/windows-helper/Program.cs` |
| P1-7 | 状态机优化（仅凭 OS 音频 IO 关闭退出、不对称防抖、自适应宽限期、取消冷却防重触、共享工具栏不退出、`suspend` 立即停录、手动覆盖）与存储安全（默认 `userData/meetings`、任务活跃及置顶禁删、先 `unlink` 后改库、低磁盘阶梯告警） | `src/main/detector/state-machine.ts`、`src/main/db/index.ts`、`docs/ARCHITECTURE.md` |

---

## 4. 演进状态与待办事项（Phase 1–4）

- **Phase 1（采集核心与检测）**：✅ 已将原 `CaptureStubs.swift` 拆分为 `ProcessProbe.swift`、`ProcessTapCapture.swift`、`ScreenCaptureEngine.swift`、`MicCapture.swift`、`CaptureSessionController.swift`、`WavWriter.swift`、`AudioResampler.swift`；已落地 `scripts/after-pack.mjs` 钩子（`chmod 755`、LGPL 检查与可选强门禁 `MEETMIND_REQUIRE_RELEASE_ASSETS=1`）。待实机完成腾讯会议/钉钉端到端 TCC 验证与助手最小 entitlements 拆分确认。
- **Phase 2（本地/云端 ASR、回声抑制与关键帧）**：✅ 已引入 `sherpa-onnx-node` + `src/main/workers/asr-worker.ts`（显式禁用 External Buffer）、`src/main/asr/model-downloader.ts`、`src/main/pipeline/{echo-dsp,keyframe-extractor,keyframe-transcoder,cloud-asr-client,vad-segmenter,speaker-clustering}.ts`。待补齐 `resources/models/silero_vad.onnx`、预置 LGPL `ffmpeg` 资产及 `src/shared/presets/local-models.ts` pinned SHA-256。
- **Phase 3（LLM 流式摘要与 UI 闭环）**：✅ 已接通 SQLite IPC CRUD、三协议 SSE 流式解析与 `stream_reset` UI 渲染、模型列表拉取、WebP->JPEG VLM 转码与关键帧选择界面、以及 Markdown 安全导出弹窗。待补齐真实 Electron GUI/E2E 自动化测试。
- **Phase 4（Windows 原生采集与打包发布）**：⏳ 待在 Windows CI/真机实现 `MeetMindHelper` 的 WGC + Media Foundation `IMFSinkWriter`（fMP4）+ WASAPI Process/Device Loopback，执行双平台签名与公证（macOS notarization / Windows Authenticode）以及 FTS5 `trigram` 迁移（`002_fts5.sql`）。
