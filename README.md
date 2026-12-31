<div align="center">

<img src="build/icon.png" width="88" height="88" alt="MeetMind Logo" />

# MeetMind

**Local-first desktop AI meeting recorder, offline transcriber & note-taker.**  
**本地优先桌面 AI 会议录制、离线转写与智能纪要工具。**

无需会议机器人进房 · 原生双轨采集 · 纯离线语音与声纹分离 · 15 家内置大模型预设与容灾

[![Platform](https://img.shields.io/badge/platform-macOS%2014.2%2B%20(Apple%20Silicon)-111827?logo=apple)](https://github.com/happiness0223/MeetMind/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-2563eb.svg)](LICENSE)
[![Local-First](https://img.shields.io/badge/privacy-Local--First-16a34a.svg)](#安全与隐私)
[![No Python Required](https://img.shields.io/badge/runtime-No%20Python%20Required-4f46e5.svg)](#离线语音与声纹分离)
[![Tests](https://img.shields.io/badge/tests-224%20passed-16a34a.svg)](#常用命令)

</div>

<p align="center">
  <img src="docs/assets/01-hero-workspace.png" alt="MeetMind 主工作区总览" width="100%" />
</p>

> [!IMPORTANT]
> **系统要求**：当前版本仅支持 **macOS 14.2+（Apple Silicon / `arm64`）**，纯音频模式依赖 macOS 14.2+ `CoreAudio Process Tap`。

---

## 为什么做 MeetMind？

平时开会往往要在腾讯会议、钉钉会议、飞书等不同软件之间来回切换，但**腾讯会议的云录制与 AI 纪要基本锁在付费会员里，钉钉会议等工具的免费转写额度也很有限**，稍微多开几场就会触发上限，跨平台甚至还得反复按月、按年订阅会员。

MeetMind 的思路很简单：**把录制、离线语音转写、说话人声纹分离和 PPT 关键帧提取全部免费放在本地电脑里不限时长运行**；只有最后的总结纪要环节按需调用你自己的大模型 API。常规会议按量 API 成本低至几分钱，搭配智谱 / 硅基流动等免费额度，或直接接入本地 **Ollama** 甚至可以做到零成本——一套工具通吃主流会议软件，数据也完全留在自己手上。

| 维度 | MeetMind | 腾讯会议 / 钉钉等内置纪要 | 常见 Python 本地脚本 |
| :--- | :--- | :--- | :--- |
| **使用成本与额度** | ✅ 本地录制/转写/声纹/关键帧完全免费不限时长；纪要自带 API 低至几分钱/场，接免费额度或 Ollama 零成本 | ❌ 需按月/按年订阅会员，或免费额度很快耗尽 | ✅ 免费开源 |
| **跨软件通用性** | ✅ 零 TCC 权限自动检测腾讯会议、钉钉（含 `DingMeeting.app`）、飞书、企微、Zoom | ❌ 绑定单一软件生态，跨平台需多头开会员 | ❌ 通常需手动启停与虚拟声卡 |
| **隐私与数据归属** | ✅ 录音、转写、纪要与密钥本地闭环，零会议机器人进房 | ❌ 音视频上传至云端，常需提示全员 | ✅ 本地处理 |
| **安装与门槛** | ✅ 原生桌面应用，零 Python / Conda 依赖，开箱即用 | ✅ 内置即用 | ❌ 需配置 Python / CUDA / 依赖环境 |
| **模型选择自由度** | ✅ 15 家内置 LLM 预设 + 自定义接口 + 容灾链 | ❌ 锁定单一内置模型 | ⚠️ 通常无 UI、无容灾 |

---

## 核心交互演示

<p align="center">
  <img src="docs/assets/demo-workflow.gif" alt="MeetMind 核心交互演示" width="100%" />
</p>

点击智能章节即可联动跳转视频与时间轴 → 切换「逐字稿」内联改名或合并说话人 → 切换双轨监听（全部声音 / 只听对方 / 只听自己）→ 浏览自动提取的 PPT 关键帧与灯箱大图。

---

## 核心特性

### 1. 零权限智能会议检测 & 原生双轨采集
- **零 TCC 权限后台检测**：融合 macOS `CoreAudio` 进程音频 IO 与窗口结构特征，启动后不会无故弹出权限框；内置 **腾讯会议（P0）**、**钉钉会议（P1，兼容嵌套 `DingMeeting.app`）**、**飞书**、**企业微信**、**Zoom** 检测规则，并支持自定义规则。
- **双模原生采集（Swift 6 Sidecar）**：
  - **纯音频模式**：采用 `CoreAudio Process Tap`（macOS `14.2+`），规避 ScreenCaptureKit 每月重复录屏授权弹窗。
  - **音视频模式**：采用 `ScreenCaptureKit` + `AVAssetWriter` fMP4（每 5 秒分片落盘，防断电/强杀损坏）。
  - 统一 JSON-Lines v1 `stdio` 协议 + `stdin` EOF 优雅收尾 + `recording_manifest.json` 双轨时钟对齐。
- **迷你防录屏浮窗（`#hud`）**：实时双轨电平条与录制计时，默认开启内容保护（`setContentProtection(true)`），避免出现在录屏画面中。

<p align="center">
  <img src="docs/assets/06-settings-recording.png" alt="自动录制与主流会议软件检测规则" width="49%" />
  <img src="docs/assets/04-floating-hud.png" alt="迷你防录屏浮窗" width="49%" />
</p>

### 2. 离线语音与声纹分离（无 Python 依赖）
- **4 合 1 本地离线 ONNX 套件**（基于 `sherpa-onnx-node`，运行于短生命周期 Electron `utilityProcess` 并禁用 External Buffer，任务结束后自动释放内存）：
  - `SenseVoice-Small (int8)`（228 MB）：中英日韩粤多语种离线转写。
  - `CAM++`（27 MB）：中文说话人声纹提取与聚类。
  - `Pyannote Seg 3.0 (int8)`（1.5 MB）：重叠语音与多人插话切分。
  - `Silero VAD`（632 KB）：低延迟静音检测与话语边界切分。
- **云端 ASR 双模切换**：内置 **硅基流动 / Groq Whisper / OpenAI Audio + 自定义接口**，自动按能力执行 Whisper `verbose_json` 宏切片或 5–25s 话语切片，统一转码 16kHz mono MP3 48kbps。
- **双层回声消除**：扬声器外放参会时，先通过 DSP 互相关（声学层）再结合文本时间窗相似度（语义层）软隐藏串音重复句，支持单场会议重跑。
- **复盘逐字稿**：多说话人彩色标签、关键词搜索高亮、逐句编辑与还原、AI 校对，以及**说话人气泡内联改名与一键合并/撤销**。

<p align="center">
  <img src="docs/assets/02-transcript-speakers.png" alt="逐字稿与声纹分离" width="100%" />
</p>

### 3. 2 阶段 PPT 关键帧提取 & 联动复盘
- 内置静态纯 **LGPL FFmpeg** 管道输出 `64×64` 灰度帧 → 纯 TS 完成 `4×4` 分块变化检测、`64-bit dHash` 去重与稳定防抖 → 仅对胜出帧生成 WebP 关键帧与缩略图（默认上限 12–16 张）。
- 支持星标重点画面、键盘灯箱预览；在配置支持视觉的大模型时可静默附带转码后的关键帧生成图文纪要，否则自动平滑降级为纯文本。
- 支持**拖拽或 `Cmd/Ctrl + I` 导入本地 MP4 / M4A 等音视频文件**，直接复用同一套转写、关键帧与纪要流水线。

<p align="center">
  <img src="docs/assets/03-keyframes-slides.png" alt="PPT 关键帧自动提取与去重" width="100%" />
</p>

### 4. 三协议 LLM 路由与容灾链
- 原生支持 `openai_compatible`、`gemini_native`、`anthropic_native` 三协议、加密自定义 Header 与局域网本地服务。
- 内置 **15 家服务商预设 + 1 个自定义入口**：智谱 BigModel、硅基流动 SiliconFlow、阿里云百炼 DashScope、火山方舟 Ark、讯飞星火 Lite、DeepSeek、Kimi、MiniMax、Google Gemini、OpenRouter、Groq、OpenAI、Anthropic Claude、Ollama（免 Key）、LM Studio（免 Key）。
- 支持 `(providerId, modelId)` 粒度 Fallback Chain、熔断器、`<think>` 思维链标签剥离、视觉 → 纯文本自动降级，以及中文感知 Token 估算 + 说话人边界 **Map-Reduce** 长会议递归汇总。
- 内置 5 套纪要模板（通用结构化 / 周会同步 / PRD 评审 / 技术方案 / 面试评估）与完整自定义模板 CRUD。

<p align="center">
  <img src="docs/assets/05-settings-models.png" alt="LLM 容灾路由与本地离线 ONNX 模型" width="100%" />
</p>

### 5. 安全与隐私
- **SecretVault 加密存储**：API Key 与自定义 Header 整块经系统 `safeStorage` 加密落盘（fail-closed，禁止明文落盘）；渲染进程永不接触明文密钥。
- **Prompt 数据围栏**：原始转写强制包裹 `<meeting_transcript>` 标签，防提示词注入。
- **渲染与网络防护**：`SafeMarkdown` 禁止原始 HTML 渲染；请求强制 `redirect: 'error'` 与 SSRF 校验；导出路径严格消毒校验。
- **自动留存管理**：支持设置原视频保留天数（过期仅清理原视频，保留音频/关键帧/纪要）、开机自启与全局快捷键。

---

## 安装与使用

### 方式一：下载 macOS 安装包（GitHub Releases）

目前提供两种 **Apple Silicon (`arm64`)** 安装包（均已内置原生采集助手与静态 LGPL FFmpeg）：

| 安装包 | 体积 | 内置模型 | 适用场景 |
| :--- | :---: | :--- | :--- |
| **`MeetMind-0.1.2-arm64.dmg`**（全量离线版） | **331 MB** | 全部 4 个 ONNX 模型（SenseVoice + CAM++ + Pyannote + Silero VAD） | 下载即用，纯离线开箱转写，无需二次下载 |
| **`MeetMind-0.1.2-arm64-lite.dmg`**（轻量版） | **152 MB** | 仅 `silero_vad.onnx`（632 KB） | 安装包更小，可在「设置 → 模型」中走 ModelScope / HF-Mirror 按需下载 |

> [!TIP]
> **首次打开提示（未签名构建）**：如当前 Release 尚未配置 Apple Developer 公证签名，macOS 首次双击可能会提示“已损坏，无法打开”。将应用拖入「应用程序」后，在终端执行以下命令移除隔离属性即可正常打开：
>
> ```bash
> xattr -cr /Applications/MeetMind.app
> ```

**macOS 权限说明**：
- 后台自动检测腾讯会议 / 钉钉会议 **零 TCC 权限**，启动后不会无故弹窗。
- 双轨录音需授权 **麦克风** 与 **系统音频（CoreAudio Process Tap）**。
- 音视频录制另需授权 **屏幕录制**（也可随时切换为纯音频模式）。

---

### 方式二：从源码运行

**环境要求**：
- Node.js `>= 22`（当前验证：`v24.14.0`）
- pnpm `>= 10`（当前验证：`11.1.1`）
- macOS `14.0+`（纯音频 Process Tap 需 `14.2+`），Swift `6.0+`（当前验证：`6.4.4`）

```bash
git clone https://github.com/happiness0223/MeetMind.git
cd MeetMind
pnpm install              # 安装依赖并拉取 Electron 二进制
pnpm dev                  # 自动检测/编译 Swift 6 采集助手并启动开发模式
```

> **中国大陆镜像加速（可选）**：
> ```bash
> export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
> pnpm install
> pnpm dev
> ```

---

## 常用命令

```bash
pnpm dev                                 # 启动开发模式（首次自动编译 Swift 采集助手）
pnpm ensure:env                          # 检查/补齐 Electron 与原生助手
node scripts/ensure-dev-env.mjs --check  # 只读检测 Electron / Helper / FFmpeg / 4 个离线模型
pnpm typecheck                           # Node + Web 双端 TypeScript 类型检查
pnpm test                                # 运行 Vitest 单元测试（29 个测试文件 / 224 项用例）
pnpm build                               # 构建 main / preload / renderer
pnpm build:macos-helper                  # release 编译 Swift 6 采集助手并写入 resources/bin/
pnpm pack:mac                            # 输出未封装 .app 目录（全量版）
pnpm pack:mac:lite                       # 输出未封装 .app 目录（轻量版）
pnpm dist:mac                            # 打包 macOS 全量离线 DMG（MeetMind-0.1.2-arm64.dmg）
pnpm dist:mac:lite                       # 打包 macOS 轻量 DMG（MeetMind-0.1.2-arm64-lite.dmg）
```

## 环境变量

| 变量名 | 作用 |
| :--- | :--- |
| `ELECTRON_MIRROR` | 安装/拉取 Electron 二进制时使用的镜像源 |
| `ELECTRON_OVERRIDE_DIST_PATH` | 覆盖本地 Electron 运行时目录 |
| `MEETMIND_HELPER_PATH` | 显式覆盖原生 `MeetMindHelper` 可执行文件路径 |
| `MEETMIND_FFMPEG_PATH` | 显式覆盖 LGPL `ffmpeg` 可执行文件路径 |
| `MEETMIND_FFMPEG_URL` | `ensure:env -- --ensure-ffmpeg` 下载 LGPL `ffmpeg` 的 HTTPS 地址 |
| `MEETMIND_FFMPEG_SHA256` | `MEETMIND_FFMPEG_URL` 对应的 SHA-256 校验值 |
| `MEETMIND_REQUIRE_FFMPEG_SHA256` | 设为 `1` 时强制要求提供 SHA-256 |
| `MEETMIND_REQUIRE_RELEASE_ASSETS` | 设为 `1` 时 `after-pack.mjs` 强制校验 LGPL `ffmpeg` 与目标变体所需模型 |
| `MEETMIND_BUILD_VARIANT` | 设为 `lite` 时 `after-pack.mjs` 仅强制校验 `silero_vad.onnx` |

---

## 目录结构

- `build/` — macOS 应用图标（`icon.icns` / `icon.png`）与 entitlements 权限声明
- `docs/` — 架构设计文档与 `docs/assets/` GitHub 展示素材（`social-preview.png` 可直接上传至仓库 `Settings → Social preview`）
- `resources/` — 本地预置的 LGPL `ffmpeg`、原生采集助手与 ONNX 模型（已加入 `.gitignore`，不提交至 Git）
- `scripts/` — 环境检测/构建脚本（`ensure-dev-env.mjs`）与打包合规校验钩子（`after-pack.mjs`）
- `src/shared/` — 共享类型、15 家内置 LLM 预设、ASR 预设、检测规则、模板与离线模型清单
- `src/main/` — Electron 主进程：`asr/`、`capture/`、`db/`、`detector/`、`ipc/`、`llm/`、`pipeline/`、`security/`、`utils/`、`workers/`
- `src/preload/` — `contextBridge` 安全 IPC 暴露层（CJS 单文件打包）
- `src/renderer/` — React 19 工作区 UI、4 分类设置弹窗与 `#hud` 悬浮窗
- `native/macos-helper/` — Swift 6 原生采集助手（macOS arm64）
- `tests/` — Vitest 单元测试套件（224 项用例）

## 文档

- [版本迭代日志](CHANGELOG.md)
- [架构设计规范](docs/ARCHITECTURE.md)
- [业务逻辑、设置架构与 GUI 框架说明](docs/LOGIC_AND_UI_ARCHITECTURE.md)
- [三方架构审计汇总](docs/AUDIT_REPORT.md)

---

## License & 第三方说明

本项目代码基于 [MIT License](LICENSE) 开源。打包发布资产中包含或集成以下第三方开源组件：
- **FFmpeg**（纯 LGPL v2.1+ 静态构建，不含 `--enable-gpl` / `--enable-nonfree`）
- **sherpa-onnx** / **SenseVoice-Small** / **CAM++**（Apache-2.0）
- **Silero VAD** / **Pyannote Segmentation 3.0**（MIT）
