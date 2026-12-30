# MeetMind 业务逻辑、设置架构与 GUI 框架说明

本文档梳理了本次 Bug 修复、业务逻辑与设置体系重构、以及新版模块化 GUI 框架的完整设计。

---

## 1. 已修复的核心 Bug 汇总

| 编号 | 位置 | 问题根因 | 修复方案 |
| :--- | :--- | :--- | :--- |
| **BUG-01 (P0)** | `src/main/asr/model-downloader.ts`<br>`src/main/workers/asr-worker.ts` | `package.json` 启用 `"type": "module"`，`electron-vite` v6 在打包 Main / Worker ESM 产物时顶部会自动注入 `const require = __shims_module__.createRequire(import.meta.url)`；两处源码再次声明 `const require = createRequire(import.meta.url)` 导致启动崩溃：`SyntaxError: Identifier 'require' has already been declared`。 | `model-downloader.ts` 移除冗余 `createRequire`，直接静态导入 `readFileSync`；`asr-worker.ts` 重命名为 `loadNativeModule = createRequire(import.meta.url)`。并新增构建产物 `node --check` 回归测试。 |
| **BUG-02 (P1)** | `src/main/asr/model-downloader.ts` | `sensevoice_small_int8` 声明 `archiveFormat: 'zip'`，但 ModelScope / HF-Mirror 地址实际是裸 `.onnx` 文件，原代码强行调用 `unzip` 导致下载必失败。 | 改为结合 URL `.zip` 后缀与实际文件头 Magic Bytes（`PK\x03\x04`）判断是否需要解压，裸 `.onnx` 镜像与 `.zip` 压缩包均可无缝安装。 |
| **BUG-03 (P1)** | `src/main/asr/asr-provider-service.ts`<br>`src/main/pipeline/asr-stage.ts` | `getReadiness()` 硬编码本地模型安装状态为 `false`；`asr-stage` 在 `local_sherpa` 模式下仍误报云端未配置错误。 | `AsrProviderService` 接入 `ModelDownloader.isModelInstalled` 反映真实本地包状态；`asr-stage` 优先识别 `local_sherpa` 并返回准确 `LOCAL_MODEL_MISSING` 提示；UI 如实告知当前离线推理引擎状态，避免误导开关破坏转写。 |
| **BUG-04 (P1)** | `src/main/llm/provider-service.ts` | 编辑已有服务商修改 `defaultModel` 时，虽然插入了新 `llm_models` 记录，但 `fallback_chain_entries` 仍指向旧模型导致修改不生效；`fetchModels` 草稿未透传 `allowInsecureLanHttp`。 | 当 `default` 容灾链仅包含该服务商自动生成的旧默认模型时，自动同步切换至新默认模型；并在 UI 正式开放完整容灾链排序管理；草稿拉取同步透传 `allowInsecureLanHttp`。 |
| **BUG-05 (P1)** | `src/main/ipc/{asr,llm,summary}-ipc.ts`<br>`src/main/index.ts` | 增删 ASR 服务商、调整 LLM 模型/容灾链、切换默认模板时未广播最新 `AppStatusSnapshot.readiness`，导致主界面与浮窗就绪态滞后。 | 统一在配置变更后触发 `broadcastStatusSnapshot`，保证主窗口与浮窗状态实时一致。 |
| **BUG-06 (P2)** | `MeetingsPage` / `MeetingListPanel` / `MeetingDetailWorkspace` | 列表默认选中可能命中已隐藏的 `discarded` 会议、标题角标计数含已丢弃会议；左侧智能章节在时间轴下方重复渲染两遍；录制状态卡片在侧栏和页面顶部重复出现。 | 统一过滤可见会议列表并修正计数与选中逻辑；合并为全局唯一 `LiveRecordingBar` 与唯一智能章节导航列表；补齐纪要置顶/删除、单场会议回声过滤重跑、全局快捷键编辑、自定义模板 CRUD、自定义 Header 编辑与容灾链排序。 |

---

## 2. 梳理后的核心业务逻辑

### 2.1 四阶段业务闭环

```mermaid
flowchart LR
  A["1. 会议检测与录制<br/>(RecordingController + Sidecar)"] --> B["2. 录后流水线 DAG<br/>(PipelineRunner)"]
  B --> C["3. 复盘工作区<br/>(音视频同步 + 纪要/逐字稿/画面)"]
  C --> D["4. 编辑与导出<br/>(说话人合并 + Markdown 导出)"]
```

1. **采集与检测（Capture & Detection）**
   - 零权限检测状态机：`IDLE → DETECTING → RECORDING ↔ GRACE_WAIT → FINALIZING → COOLDOWN`，与手动录制 `RECORDING_MANUAL` 共享统一实时控制条和 `#hud` 浮窗。
   - 按采集模式区分权限依赖：`audio_only` 仅需麦克风 + 系统音频；`video_audio` 另需屏幕录制。
2. **后处理流水线（Pipeline DAG）**
   - 单一调度器 `PipelineRunner` 执行：`media_finalize → [keyframe_extract (并发, 可静默降级), diarize_merge] → asr → summarize`。
   - 自动化策略全部收口至 `asr_settings` 单一事实来源：`autoProcessAfterRecording`、`autoSummarizeAfterAsr`、`autoProcessRecovered`、`echoSuppressionPolicy`。
3. **复盘与协同（Review Workspace）**
   - 单主时钟 `MediaSyncEngine` 保证独立音轨与视频零回声双轨同步，60fps 播放头直接更新 DOM，避免高频 React 重渲染。
   - 右侧三标签：**纪要**（模板切换 / 流式生成 / 历史版本置顶与删除 / 时间戳锚点跳转）、**逐字稿**（关键词高亮 / 发言人内联改名与合并 / 逐句编辑与还原 / 自动跟随）、**画面**（关键帧网格 / 星标重点 / 键盘灯箱）。
4. **Renderer 全局状态单源化**
   - `AppContext`：全局唯一 `onStatusChanged` 订阅、唯一 `useLiveRecordingTimer`、带并发锁的权限刷新、全局 `ToastHost` 与引用计数型模态层栈（保证 `Esc` 逐层关闭）。
   - `SettingsContext`：所有设置页共享同一套 LLM / ASR / 本地模型 / 模板 / 检测规则状态，彻底消除跨面板不同步。

---

## 3. 梳理后的 4 分类扁平设置体系

当前 UI 通过条件弹窗 `SettingsModal` 呈现 **4 个平级设置分类**（并保留 `SettingsSection` 历史别名供菜单栏 / 托盘路由兼容）：

| 设置分类 | `PrimarySettingsSection` | 唯一管理的持久化数据与业务能力 | 兼容旧路由别名 |
| :--- | :--- | :--- | :--- |
| **通用与权限** | `general` | macOS/Windows 三项系统权限探测、授权引导与诊断详情；外观主题、目录与通用偏好 | `permissions` |
| **模型** | `models` | 就绪总览、`llm_providers`（三协议 / 加密 Key / 加密自定义 Header / 局域网 HTTP / 模型拉取 / 连通测试）、`llm_models`、`fallback_chain_entries` 容灾链、`asr_providers`（支持复用 LLM 密钥或独立端点）与本地离线 ONNX 模型包下载管理 | `ai`, `transcription` |
| **自动录制** | `recording` | `recording_settings`（自动检测开关、默认采集模式、最短有效时长、原视频留存周期、存储目录、全局快捷键）、`detection_rules` 内置/自定义规则与实时进程探测 | `detection` |
| **纪要模板** | `templates` | `prompt_templates` 完整 CRUD（内置模板预览 / 设为默认 / 一键复制 / 新建与编辑自定义模板 / 占位符插入 / 删除） | — |

---

## 4. 现行模块化 GUI 框架结构

```text
src/renderer/src/
├── main.tsx                     # 入口（主窗口 vs #hud 浮窗）
├── App.tsx                      # AppProvider + SettingsProvider + MeetingsPage + 条件 SettingsModal + ToastHost
├── context/
│   ├── AppContext.tsx           # 运行时状态、录制动作、权限、导航、模态栈、Toast
│   └── SettingsContext.tsx      # 设置域统一数据层与下载进度订阅
├── hooks/
│   ├── useLiveRecordingTimer.ts
│   ├── useMeetingDetailSync.ts
│   └── useMeetingPlayerController.ts
├── utils/                       # format.ts, media-sync-engine.ts, theme.ts, timeline-index.ts
├── styles/                      # 8 个模块化样式表
│   ├── index.css
│   ├── tokens.css               # 语义设计令牌（色彩、层级、圆角、阴影、字体）
│   ├── base.css                 # 重置、滚动条、动画
│   ├── primitives.css           # 按钮、输入、卡片、徽章、开关、分段器、抽屉、弹窗
│   ├── shell.css                # 侧栏桌面壳、全局横幅、实时录制条
│   ├── meetings.css             # 会议列表、双栏复盘台、播放器、时间轴、逐字稿
│   ├── settings.css             # 4 分类设置弹窗布局
│   └── hud.css                  # 340×156 暗色毛玻璃迷你浮窗
├── components/
│   ├── ui/                      # Badge, Button, Drawer（暂保留）, EmptyState, SegmentedControl, SelectMenu, Switch, ToastHost
│   ├── meetings/                # KeyframesTab, LiveRecordingBar, MediaPlayerSection, MeetingDetailWorkspace, MeetingHeaderBar, MeetingListPanel, MeetingStatusStrip, OnboardingView, SetupGuideEmptyState, SpeakerPopover, SummaryTab, TimelineScrubber, TranscriptRow, TranscriptTab
│   ├── HudView.tsx              # 迷你浮窗视图
│   └── SafeMarkdown.tsx         # 安全 Markdown + 时间戳锚点按钮
└── pages/
    ├── MeetingsPage.tsx
    ├── SettingsModal.tsx        # 现行 4 分类设置弹窗
    ├── SettingsPage.tsx         # 兼容导出（内部复用 SettingsModalContent，暂保留）
    └── settings/                # GeneralPermissionsTab, ModelsTab, AutoRecordingTab, TemplatesTab, ProviderDrawer（暂保留）
```
