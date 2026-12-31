import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { DEFAULT_ECHO_SUPPRESSION_CONFIG } from '@shared/types/asr';
import type { DetectionRuleUpsertInput, RecordingSettings } from '@shared/types/detection';
import {
  IPC_CHANNELS,
  type AppReadinessSnapshot,
  type AppSettings,
  type AppStatusSnapshot,
  type BatchDeleteMeetingsResult,
  type ImportMediaInput,
  type ImportMediaResult,
  type InspectMediaFilesResult,
  type MeetingDetailBundle,
  type OpenExternalResult,
  type PickedMediaFileInfo,
  type ProofreadTranscriptResult,
  type SettingsSection,
  type SpeakerMutationResult,
  type UpdateKeyframeInput,
  type UpdateMeetingFlagsInput,
} from '@shared/types/ipc';
import type { CaptureMode, KeyframeRecord, KeyframeView } from '@shared/types/meeting';
import { AsrProviderService } from './asr/asr-provider-service';
import { ModelDownloader } from './asr/model-downloader';
import {
  buildKeyframeMediaUrls,
  handleMeetMindMediaRequest,
} from './capture/media-protocol';
import { RecordingController } from './capture/recording-controller';
import { DbAdapter } from './db';
import { LlmRepository } from './db/llm-repository';
import {
  configureIpcSenderGuard,
  createGuardedIpcMain,
  isAllowedAppOrigin,
} from './ipc/ipc-guard';
import { registerAsrIpcHandlers } from './ipc/asr-ipc';
import { registerLlmIpcHandlers } from './ipc/llm-ipc';
import {
  createElectronHostPermissionProbe,
  registerPermissionsIpcHandlers,
} from './ipc/permissions-ipc';
import { registerPipelineIpcHandlers } from './ipc/pipeline-ipc';
import { registerSummaryIpcHandlers } from './ipc/summary-ipc';
import { LlmProviderService } from './llm/provider-service';
import { LlmRouter } from './llm/router';
import { SummaryService } from './llm/summary-service';
import { TranscriptProofreadService } from './llm/transcript-proofread-service';
import { registerM1PipelineExecutors } from './pipeline/asr-stage';
import { CloudAsrClient } from './pipeline/cloud-asr-client';
import { GccPhatGateSuppressor } from './pipeline/echo-dsp';
import { resolveFfmpegBinary } from './pipeline/ffmpeg-locator';
import {
  DIALOG_MEDIA_EXTENSIONS,
  importLocalMediaFiles,
  inspectLocalMediaFiles,
} from './pipeline/media-importer';
import { createKeyframeExtractExecutor } from './pipeline/keyframe-extractor';
import { FfmpegKeyframeTranscoder } from './pipeline/keyframe-transcoder';
import {
  isLocalSherpaEngineAvailable,
  LocalAsrWorkerClient,
} from './pipeline/local-asr-client';
import { markEchoSuppressedSegments } from './pipeline/orchestrator';
import { RetentionScheduler } from './pipeline/retention-scheduler';
import { PipelineRunner } from './pipeline/runner';
import { sanitizeFilename, SecretVault } from './security/keystore';
import { initDiagnosticLogger, type DiagnosticLogger } from './utils/logger';
import {
  createTrayTemplatePng,
  formatDarwinTrayTitle,
  type TrayIconVariant,
} from './utils/tray-icon';

// Must be registered BEFORE app.whenReady() so `<video>` / `<audio>` can stream local files safely.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'meetmind-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: false,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let hudWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let dbAdapter: DbAdapter | null = null;
let secretVault: SecretVault | null = null;
let asrProviderService: AsrProviderService | null = null;
let cloudAsrClient: CloudAsrClient | null = null;
let llmRouter: LlmRouter | null = null;
let llmRepo: LlmRepository | null = null;
let llmProviderService: LlmProviderService | null = null;
let summaryService: SummaryService | null = null;
let transcriptProofreadService: TranscriptProofreadService | null = null;
let pipelineRunner: PipelineRunner | null = null;
let modelDownloader: ModelDownloader | null = null;
let retentionScheduler: RetentionScheduler | null = null;
let localAsrWorkerClient: LocalAsrWorkerClient | null = null;
let controller: RecordingController | null = null;
let diagnosticLogger: DiagnosticLogger | null = null;
let defaultStorageRoot = '';
let registeredManualShortcut: string | null = null;
let lastTrayMenuKey = '';
let lastTrayIconVariant: TrayIconVariant | null = null;
let trayIconsCache: Record<TrayIconVariant, Electron.NativeImage> | null = null;
let isShuttingDownForQuit = false;
let cspRegistered = false;
const activeImportControllers = new Set<AbortController>();

const HUD_TOGGLE_SHORTCUT = 'CommandOrControl+Shift+M';
const BEFORE_QUIT_TIMEOUT_MS = 8_000;

const PROD_CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' meetmind-media: data: blob:; media-src 'self' meetmind-media: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function buildCspHeader(): string {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!devUrl) return PROD_CSP_HEADER;
  try {
    const parsed = new URL(devUrl);
    const origin = parsed.origin;
    const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsOrigin = `${wsProtocol}//${parsed.host}`;
    return `default-src 'self'; script-src 'self' 'unsafe-inline' ${origin}; style-src 'self' 'unsafe-inline' ${origin}; img-src 'self' meetmind-media: data: blob: ${origin}; media-src 'self' meetmind-media: blob:; font-src 'self' data: ${origin}; connect-src 'self' ${origin} ${wsOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  } catch {
    return PROD_CSP_HEADER;
  }
}

function isAllowedAppNavigation(targetUrl: string): boolean {
  return isAllowedAppOrigin(targetUrl, {
    devUrl: process.env.ELECTRON_RENDERER_URL,
    rendererDir: resolve(__dirname, '../renderer'),
  });
}

function ensureSessionCspRegistered(): void {
  if (cspRegistered) return;
  cspRegistered = true;
  const cspHeader = buildCspHeader();
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith('meetmind-media://')) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [cspHeader],
      },
    });
  });
  // Deny-by-default web permissions; native capture permissions flow strictly via MeetMindHelper/systemPreferences.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function applyWebContentsGuards(win: BrowserWindow): void {
  ensureSessionCspRegistered();
  // Deny-by-default external window opening (#5 P1-5).
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Block navigation away from the local app origin.
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppNavigation(targetUrl)) {
      event.preventDefault();
    }
  });
  // Never allow embedded <webview> tags.
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error(`[MeetMind] Preload script failed (${preloadPath}):`, error);
  });
}

function getPreloadPath(): string {
  // Must remain `.cjs` (CommonJS) because BrowserWindow runs with `sandbox: true`.
  return join(__dirname, '../preload/index.cjs');
}

function loadRendererRoute(win: BrowserWindow, hash?: string): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    win.loadURL(hash ? `${devUrl}#${hash}` : devUrl);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined);
  }
}

function isSilentLoginLaunch(): boolean {
  if (process.argv.includes('--hidden')) return true;
  if (process.platform === 'darwin') {
    try {
      return Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
    } catch {
      return false;
    }
  }
  return false;
}

function applyLoginItemSetting(openAtLogin: boolean): void {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  try {
    app.setLoginItemSettings({
      openAtLogin,
      args: ['--hidden'],
    });
  } catch (err) {
    console.warn('[MeetMind] Failed to update login item settings:', err);
  }
}

function createMainWindow(showOnReady = true): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 920,
    minHeight: 600,
    show: false,
    title: 'MeetMind',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1E1F23' : '#FFFFFF',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 14, y: 15 },
        }
      : {}),
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  applyWebContentsGuards(win);
  loadRendererRoute(win);
  if (showOnReady) {
    win.once('ready-to-show', () => win.show());
  }
  win.on('closed', () => {
    mainWindow = null;
  });
  return win;
}

/**
 * Floating mini HUD (#7 P0-4):
 * - Keeps `setContentProtection(true)` (effective on Windows WGC & legacy macOS capturers).
 * - On macOS 15-27 ScreenCaptureKit, `excludeOwnPid` excludes HUD from MeetMind's own video.mp4,
 *   and a 1-click "Hide HUD to Menu Bar" action covers third-party fullscreen sharing.
 */
function createHudWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 340,
    height: 156,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  applyWebContentsGuards(win);
  loadRendererRoute(win, 'hud');
  win.on('closed', () => {
    hudWindow = null;
  });
  return win;
}

// -----------------------------------------------------------------------------
// Programmatic monochrome Retina template Tray icon (18x18 @1x + 36x36 @2x)
// -----------------------------------------------------------------------------

function buildRetinaTrayIcon(variant: TrayIconVariant): Electron.NativeImage {
  const img = nativeImage.createEmpty();
  img.addRepresentation({
    scaleFactor: 1,
    width: 18,
    height: 18,
    buffer: createTrayTemplatePng(variant, { logicalSize: 18, scaleFactor: 1 }),
  });
  img.addRepresentation({
    scaleFactor: 2,
    width: 36,
    height: 36,
    buffer: createTrayTemplatePng(variant, { logicalSize: 18, scaleFactor: 2 }),
  });
  if (process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function getTrayIcon(variant: TrayIconVariant): Electron.NativeImage {
  if (!trayIconsCache) {
    trayIconsCache = {
      idle: buildRetinaTrayIcon('idle'),
      recording: buildRetinaTrayIcon('recording'),
    };
  }
  return trayIconsCache[variant];
}

function formatDurationMmSs(durationMs: number): string {
  const totalSec = Math.max(0, Math.floor(durationMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function showOrFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function toggleSettingsInMainWindow(section?: SettingsSection): void {
  const wasMissing = !mainWindow || mainWindow.isDestroyed();
  showOrFocusMainWindow();
  const target = mainWindow;
  if (!target || target.isDestroyed()) return;

  const dispatch = (): void => {
    if (!target.isDestroyed()) {
      target.webContents.send(IPC_CHANNELS.APP_TOGGLE_SETTINGS, section);
    }
  };

  if (wasMissing || target.webContents.isLoading()) {
    target.webContents.once('did-finish-load', dispatch);
  } else {
    dispatch();
  }
}

function createApplicationMenu(): void {
  const isMac = process.platform === 'darwin';
  const settingsItem: Electron.MenuItemConstructorOptions = {
    label: '设置…',
    accelerator: 'CommandOrControl+,',
    click: () => toggleSettingsInMainWindow(),
  };

  const template: Electron.MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        settingsItem,
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  } else {
    template.push({
      label: '文件',
      submenu: [settingsItem, { type: 'separator' }, { role: 'quit' }],
    });
  }

  template.push(
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  );

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function toggleHudVisibility(): void {
  if (!hudWindow) {
    hudWindow = createHudWindow();
  }
  if (hudWindow.isVisible()) {
    hudWindow.hide();
  } else {
    hudWindow.showInactive();
  }
}

function updateTrayDisplay(snapshot: AppStatusSnapshot): void {
  if (!tray) return;

  const state = snapshot.detectorState;
  const isRecording = state === 'RECORDING' || state === 'RECORDING_MANUAL';
  const isGrace = state === 'GRACE_WAIT';
  const isActive = isRecording || isGrace;

  const nextIconVariant: TrayIconVariant = isRecording ? 'recording' : 'idle';
  if (nextIconVariant !== lastTrayIconVariant) {
    lastTrayIconVariant = nextIconVariant;
    tray.setImage(getTrayIcon(nextIconVariant));
  }

  if (process.platform === 'darwin') {
    tray.setTitle(
      formatDarwinTrayTitle({
        isRecording,
        isGrace,
        activeDurationMs: snapshot.activeDurationMs,
      }),
    );
  }

  const tooltipSuffix = isRecording
    ? `正在录制 (${formatDurationMmSs(snapshot.activeDurationMs)})`
    : isGrace
      ? '宽限等待中'
      : '待命中';
  tray.setToolTip(`MeetMind · ${tooltipSuffix}`);

  const menuKey = `${state}|${snapshot.activeCaptureMode ?? 'none'}|${snapshot.activeAppName ?? ''}`;
  if (menuKey === lastTrayMenuKey) {
    return;
  }
  lastTrayMenuKey = menuKey;

  const statusLabel = isRecording
    ? `● 录制中 · ${snapshot.activeAppName ?? '手动录制'} (${snapshot.activeCaptureMode === 'audio_only' ? '仅录音' : '音视频'})`
    : isGrace
      ? `⏳ 宽限期 · ${snapshot.activeAppName ?? '会议'}`
      : state === 'DETECTING'
        ? '◎ 正在检测会议信号...'
        : 'MeetMind · 待命中';

  const items: Electron.MenuItemConstructorOptions[] = [
    { label: statusLabel, enabled: false },
    { type: 'separator' },
  ];

  if (!isActive) {
    items.push(
      {
        label: '开始录制（音视频）',
        click: () => {
          void controller?.startManualRecording('video_audio');
        },
      },
      {
        label: '开始录制（仅双轨录音）',
        click: () => {
          void controller?.startManualRecording('audio_only');
        },
      },
    );
  } else {
    if (snapshot.activeCaptureMode === 'video_audio') {
      items.push({
        label: '一键切换仅录音',
        click: () => {
          void controller?.switchToAudioOnly();
        },
      });
    }
    items.push(
      {
        label: '停止并保存录制',
        click: () => {
          void controller?.stopRecording();
        },
      },
      {
        label: '取消并放弃本次录制',
        click: () => {
          void controller?.cancelActiveRecording();
        },
      },
    );
  }

  items.push(
    { type: 'separator' },
    {
      label: '显示/隐藏浮窗 HUD',
      accelerator: HUD_TOGGLE_SHORTCUT,
      click: () => toggleHudVisibility(),
    },
    {
      label: '打开主窗口',
      click: () => showOrFocusMainWindow(),
    },
    {
      label: '设置…',
      accelerator: 'CommandOrControl+,',
      click: () => toggleSettingsInMainWindow(),
    },
    { type: 'separator' },
    {
      label: '退出 MeetMind',
      click: () => app.quit(),
    },
  );

  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray(): void {
  lastTrayIconVariant = 'idle';
  tray = new Tray(getTrayIcon('idle'));
  tray.setToolTip('MeetMind');
  if (controller) {
    updateTrayDisplay(controller.getStatusSnapshot());
  }
}

function buildAppReadiness(): AppReadinessSnapshot | undefined {
  if (!asrProviderService || !llmProviderService) return undefined;
  return {
    ...asrProviderService.getReadiness(),
    ...llmProviderService.getReadinessInfo(),
  };
}

function broadcastStatusSnapshot(snapshot: AppStatusSnapshot): void {
  const enriched: AppStatusSnapshot = {
    ...snapshot,
    readiness: snapshot.readiness ?? buildAppReadiness(),
  };
  for (const win of [mainWindow, hudWindow]) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.APP_STATUS_CHANGED, enriched);
    }
  }
  updateTrayDisplay(enriched);
}

// -----------------------------------------------------------------------------
// Global Shortcuts
// -----------------------------------------------------------------------------

function registerGlobalShortcuts(manualShortcut: string): void {
  globalShortcut.unregisterAll();
  registeredManualShortcut = null;

  try {
    globalShortcut.register(HUD_TOGGLE_SHORTCUT, () => {
      toggleHudVisibility();
    });
  } catch (err) {
    console.error('[MeetMind] Failed to register HUD toggle shortcut:', err);
  }

  const trimmed = manualShortcut.trim();
  if (trimmed && trimmed !== HUD_TOGGLE_SHORTCUT) {
    try {
      const ok = globalShortcut.register(trimmed, () => {
        if (!controller) return;
        const state = controller.getDetectorState();
        if (state === 'FINALIZING') return;
        if (state === 'RECORDING' || state === 'RECORDING_MANUAL' || state === 'GRACE_WAIT') {
          void controller.stopRecording();
        } else {
          const settings = controller.getSettings();
          void controller.startManualRecording(settings.defaultCaptureMode);
        }
      });
      if (ok) {
        registeredManualShortcut = trimmed;
      }
    } catch (err) {
      console.error(`[MeetMind] Failed to register manual shortcut "${trimmed}":`, err);
    }
  }
}

// -----------------------------------------------------------------------------
// Privileged `meetmind-media://` Range-capable local media protocol
// -----------------------------------------------------------------------------

const SAFE_ID_SCHEMA = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,128}$/);

function toKeyframeView(kf: KeyframeRecord): KeyframeView {
  const urls = buildKeyframeMediaUrls(kf.meetingId, kf.id);
  return {
    ...kf,
    imageUrl: urls.imageUrl,
    thumbUrl: urls.thumbUrl,
  };
}

function buildMeetingDetailBundle(meetingId: string): MeetingDetailBundle | null {
  if (!dbAdapter) return null;
  const meeting = dbAdapter.getMeeting(meetingId);
  if (!meeting) return null;
  return {
    meeting,
    speakers: dbAdapter.listSpeakers(meetingId),
    // Return echo-suppressed rows too so Renderer can soft-hide by default and show counts.
    segments: dbAdapter.listSegments(meetingId, true),
    keyframes: dbAdapter.listKeyframes(meetingId).map(toKeyframeView),
    summaries: dbAdapter.listSummaries(meetingId),
    pipelineState: pipelineRunner?.getMeetingState(meetingId),
  };
}

function readSpeakerMutationResult(speakerId: string): SpeakerMutationResult | null {
  if (!dbAdapter) return null;
  const row = dbAdapter.db
    .prepare('SELECT meeting_id FROM speakers WHERE id = ?')
    .get(speakerId) as { meeting_id: string } | undefined;
  if (!row) return null;
  const meeting = dbAdapter.getMeeting(row.meeting_id);
  if (!meeting) return null;
  return {
    speakers: dbAdapter.listSpeakers(row.meeting_id),
    speakerRevision: meeting.speakerRevision,
  };
}

function registerMediaProtocol(): void {
  protocol.handle('meetmind-media', (request) => {
    if (!controller || !dbAdapter) {
      return new Response('Service Unavailable', {
        status: 503,
        headers: { 'X-Content-Type-Options': 'nosniff' },
      });
    }
    const db = dbAdapter;
    const storageRoot = controller.getSettings().storageRoot;
    return handleMeetMindMediaRequest(request, {
      storageRoot,
      getMeeting: (meetingId) => db.getMeeting(meetingId),
      getKeyframe: (meetingId, keyframeId) => db.getKeyframe(meetingId, keyframeId),
    });
  });
}

// -----------------------------------------------------------------------------
// IPC Handlers
// -----------------------------------------------------------------------------

// Security: `storageRoot` is intentionally excluded from Renderer-driven `APP_UPDATE_SETTINGS`
// and may ONLY be changed via the main-process native folder picker (`APP_SELECT_STORAGE_DIR`).
const RecordingSettingsPatchSchema = z
  .object({
    defaultCaptureMode: z.enum(['video_audio', 'audio_only']).optional(),
    minDurationMs: z.number().int().min(1_000).max(3_600_000).optional(),
    videoRetentionDays: z.number().int().min(0).max(3_650).optional(),
    autoDetectEnabled: z.boolean().optional(),
    openAtLogin: z.boolean().optional(),
    globalShortcut: z.string().trim().max(128).optional(),
  })
  .strict();

const DetectionRuleUpsertSchema = z.object({
  id: SAFE_ID_SCHEMA.optional(),
  name: z.string().trim().min(1).max(120),
  platform: z.enum(['macos', 'windows', 'both']),
  bundleOrProcessList: z.array(z.string().trim().min(1).max(256)).min(1).max(64),
  windowTitleRegex: z.string().max(256).nullable(),
  requireAudioActivity: z.boolean(),
  priority: z.number().int().min(1).max(10_000),
  isEnabled: z.boolean(),
});

const AppSettingsPatchSchema = z
  .object({
    allowAutoFailover: z.boolean().optional(),
  })
  .strict();

const ExternalUrlSchema = z.string().trim().min(1).max(2_048);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const CaptureModeSchema = z.enum(['video_audio', 'audio_only']);

function registerIpcHandlers(): void {
  configureIpcSenderGuard(() => ({
    devUrl: process.env.ELECTRON_RENDERER_URL,
    rendererDir: resolve(__dirname, '../renderer'),
  }));
  const guardedIpc = createGuardedIpcMain(ipcMain);

  guardedIpc.handle(IPC_CHANNELS.APP_GET_STATUS, () => {
    if (!controller) {
      throw new Error('RecordingController is not initialized.');
    }
    return {
      ...controller.getStatusSnapshot(),
      readiness: buildAppReadiness(),
    };
  });

  registerPermissionsIpcHandlers(guardedIpc, () => controller);

  if (!dbAdapter || !llmProviderService || !llmRepo || !asrProviderService || !pipelineRunner) {
    throw new Error('Core main-process services are not initialized.');
  }
  const db = dbAdapter;
  const runner = pipelineRunner;

  registerLlmIpcHandlers(guardedIpc, llmProviderService, () => {
    if (controller) {
      broadcastStatusSnapshot(controller.getStatusSnapshot());
    }
  });
  registerAsrIpcHandlers(
    guardedIpc,
    asrProviderService,
    () => {
      if (controller) {
        broadcastStatusSnapshot(controller.getStatusSnapshot());
      }
    },
    {
      modelDownloader: modelDownloader ?? undefined,
      openModelsDir: async () => {
        if (!modelDownloader) return { opened: false };
        mkdirSync(modelDownloader.modelsRoot, { recursive: true });
        const err = await shell.openPath(modelDownloader.modelsRoot);
        return { opened: err === '' };
      },
    },
  );
  registerPipelineIpcHandlers(guardedIpc, runner);
  registerSummaryIpcHandlers(guardedIpc, {
    db,
    llmRepo,
    enqueueManualSummarize: (input) =>
      runner.enqueueManualSummarize(input.meetingId, {
        templateId: input.templateId,
        preferredModelRowId: input.preferredModelRowId ?? null,
        preferredProviderId: input.preferredProviderId ?? null,
        useVision: input.useVision,
        keyframeIds: input.keyframeIds,
      }),
    cancelSummarize: ({ jobId, meetingId }) => {
      if (jobId) {
        return { cancelled: runner.cancelJobById(jobId, 'Cancelled by user') };
      }
      if (meetingId) {
        const summarizeJobId = runner
          .getMeetingState(meetingId)
          .stages.find((s) => s.stage === 'summarize')?.jobId;
        if (summarizeJobId) {
          return { cancelled: runner.cancelJobById(summarizeJobId, 'Cancelled by user') };
        }
      }
      return { cancelled: false };
    },
    showExportSaveDialog: async (defaultFilename, contentMd) => {
      const safeName = sanitizeFilename(
        defaultFilename.replace(/\.md$/i, ''),
        'meeting-summary',
      );
      const result = await dialog.showSaveDialog({
        title: '导出会议纪要',
        defaultPath: `${safeName}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (result.canceled || !result.filePath) {
        return { saved: false };
      }
      try {
        writeFileSync(result.filePath, contentMd, 'utf8');
        return { saved: true, path: result.filePath };
      } catch (err) {
        diagnosticLogger?.error('Export', 'Failed to write exported summary markdown', err);
        return { saved: false };
      }
    },
    onDefaultTemplateChanged: () => {
      if (controller) {
        broadcastStatusSnapshot(controller.getStatusSnapshot());
      }
    },
  });

  guardedIpc.handle(IPC_CHANNELS.APP_GET_SETTINGS, () => {
    if (!controller) {
      throw new Error('RecordingController is not initialized.');
    }
    return controller.getSettings();
  });

  guardedIpc.handle(
    IPC_CHANNELS.APP_UPDATE_SETTINGS,
    (_evt, rawPatch: Partial<RecordingSettings>) => {
      if (!controller) {
        throw new Error('RecordingController is not initialized.');
      }
      const patch = RecordingSettingsPatchSchema.parse(rawPatch ?? {});
      const updated = controller.updateSettings(patch);
      if (patch.openAtLogin !== undefined) {
        applyLoginItemSetting(updated.openAtLogin);
      }
      if (updated.globalShortcut !== registeredManualShortcut) {
        registerGlobalShortcuts(updated.globalShortcut);
      }
      return updated;
    },
  );

  guardedIpc.handle(IPC_CHANNELS.APP_SET_HUD_VISIBLE, (_evt, visible: boolean) => {
    const validVisible = z.boolean().parse(visible);
    if (!hudWindow) hudWindow = createHudWindow();
    if (validVisible) hudWindow.showInactive();
    else hudWindow.hide();
  });

  guardedIpc.handle(IPC_CHANNELS.APP_HIDE_HUD_TO_TRAY, () => {
    hudWindow?.hide();
  });

  guardedIpc.handle(IPC_CHANNELS.APP_SELECT_STORAGE_DIR, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择 MeetMind 会议存储目录',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const selected = result.filePaths[0];
    if (controller) {
      controller.updateSettings({ storageRoot: selected });
    }
    return selected;
  });

  guardedIpc.handle(IPC_CHANNELS.APP_OPEN_STORAGE_DIR, async () => {
    const dir = controller?.getSettings().storageRoot ?? defaultStorageRoot;
    if (!dir) return { opened: false };
    mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return { opened: err === '' };
  });

  guardedIpc.handle(IPC_CHANNELS.APP_OPEN_LOGS_DIR, async () => {
    const dir = diagnosticLogger?.getLogsDir() ?? join(app.getPath('userData'), 'logs');
    mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return { opened: err === '', path: dir };
  });

  guardedIpc.handle(IPC_CHANNELS.APP_READ_RECENT_LOGS, (_evt, maxLines?: number) => {
    const parsedMax = z.number().finite().min(10).max(2000).optional().parse(maxLines);
    const safeMax = parsedMax ?? 200;
    return {
      path: diagnosticLogger?.getLogFilePath() ?? join(app.getPath('userData'), 'logs', 'meetmind.log'),
      content: diagnosticLogger?.readRecentLines(safeMax) ?? '',
    };
  });

  guardedIpc.handle(IPC_CHANNELS.APP_GET_APP_SETTINGS, (): AppSettings => {
    if (!dbAdapter) {
      throw new Error('Database not initialized.');
    }
    return dbAdapter.getAppSettings();
  });

  guardedIpc.handle(
    IPC_CHANNELS.APP_UPDATE_APP_SETTINGS,
    (_evt, rawPatch: Partial<AppSettings>): AppSettings => {
      if (!dbAdapter) {
        throw new Error('Database not initialized.');
      }
      const patch = AppSettingsPatchSchema.parse(rawPatch ?? {});
      return dbAdapter.updateAppSettings(patch);
    },
  );

  // Open strictly validated http/https external links in the OS default browser.
  guardedIpc.handle(
    IPC_CHANNELS.APP_OPEN_EXTERNAL,
    async (_evt, rawUrl: string): Promise<OpenExternalResult> => {
      const parsedInput = ExternalUrlSchema.safeParse(rawUrl);
      if (!parsedInput.success) {
        return { ok: false, error: '无效的外部链接。' };
      }
      const candidate = parsedInput.data;
      if (hasControlChars(candidate)) {
        return { ok: false, error: '外部链接包含非法控制字符。' };
      }
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        return { ok: false, error: '外部链接格式不正确。' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: `不支持的外部链接协议：${parsed.protocol}` };
      }
      try {
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        diagnosticLogger?.warn('ExternalLink', 'shell.openExternal failed', {
          origin: parsed.origin,
          error: message,
        });
        return { ok: false, error: message };
      }
    },
  );

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_LIST, () => dbAdapter?.listMeetings() ?? []);

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_GET_DETAIL, (_evt, meetingId: string) => {
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    return buildMeetingDetailBundle(validId);
  });

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_UPDATE_TITLE,
    (_evt, meetingId: string, title: string) => {
      if (!dbAdapter) return null;
      const validId = SAFE_ID_SCHEMA.parse(meetingId);
      const validTitle = z.string().trim().min(1).max(120).parse(title);
      return dbAdapter.updateMeetingTitle(validId, validTitle);
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_UPDATE_FLAGS,
    (_evt, rawInput: UpdateMeetingFlagsInput): MeetingDetailBundle | null => {
      if (!dbAdapter) return null;
      const input = z
        .object({
          meetingId: SAFE_ID_SCHEMA,
          keepVideoForever: z.boolean().optional(),
          echoSuppressionEnabled: z.boolean().optional(),
          rerunEchoFilter: z.boolean().optional(),
        })
        .parse(rawInput);

      const meeting = dbAdapter.getMeeting(input.meetingId);
      if (!meeting) return null;

      if (input.keepVideoForever !== undefined) {
        dbAdapter.setMeetingKeepVideoForever(input.meetingId, input.keepVideoForever);
      }
      if (input.echoSuppressionEnabled !== undefined || input.rerunEchoFilter === true) {
        const nextEnabled = input.echoSuppressionEnabled ?? meeting.echoSuppressionEnabled;
        const allSegs = dbAdapter.listSegments(input.meetingId, true);
        let suppressedIds: string[] = [];
        if (nextEnabled) {
          const marked = markEchoSuppressedSegments(
            allSegs.map((s) => ({ ...s, isEchoSuppressed: false })),
            { ...DEFAULT_ECHO_SUPPRESSION_CONFIG, enabled: true },
          );
          suppressedIds = marked.filter((s) => s.isEchoSuppressed).map((s) => s.id);
        }
        dbAdapter.updateMeetingEchoSuppression(input.meetingId, nextEnabled, suppressedIds);
      }

      return buildMeetingDetailBundle(input.meetingId);
    },
  );

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_PURGE_VIDEO, async (_evt, meetingId: string) => {
    if (!dbAdapter || !controller) {
      return { purged: false, reason: 'not_found' as const };
    }
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    return dbAdapter.purgeMeetingVideo(validId, controller.getSettings().storageRoot);
  });

  guardedIpc.handle(IPC_CHANNELS.KEYFRAMES_LIST, (_evt, meetingId: string): KeyframeView[] => {
    if (!dbAdapter) return [];
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    return dbAdapter.listKeyframes(validId).map(toKeyframeView);
  });

  guardedIpc.handle(
    IPC_CHANNELS.KEYFRAMES_UPDATE,
    (_evt, rawInput: UpdateKeyframeInput): KeyframeView | null => {
      if (!dbAdapter) return null;
      const input = z
        .object({
          meetingId: SAFE_ID_SCHEMA,
          keyframeId: SAFE_ID_SCHEMA,
          selectedForLlm: z.boolean().optional(),
          isPinned: z.boolean().optional(),
        })
        .parse(rawInput);
      const updated = dbAdapter.updateKeyframeSelection(input.meetingId, input.keyframeId, {
        selectedForLlm: input.selectedForLlm,
        isPinned: input.isPinned,
      });
      return updated ? toKeyframeView(updated) : null;
    },
  );

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_START_MANUAL, (_evt, mode: CaptureMode) => {
    const validMode = CaptureModeSchema.parse(mode);
    if (!controller) return { ok: false, state: 'IDLE' as const };
    return controller.startManualRecording(validMode);
  });

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_STOP, () => {
    if (!controller) return { ok: false, state: 'IDLE' as const };
    return controller.stopRecording();
  });

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_CANCEL_ACTIVE, () => {
    if (!controller) return { ok: false, state: 'IDLE' as const };
    return controller.cancelActiveRecording();
  });

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_SWITCH_TO_AUDIO_ONLY, () => {
    if (!controller) return { ok: false, mode: null };
    return controller.switchToAudioOnly();
  });

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_DELETE, (_evt, meetingId: string) => {
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    if (!controller) return { deleted: false };
    return controller.deleteMeeting(validId);
  });

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_BATCH_DELETE,
    async (_evt, rawMeetingIds: string[]): Promise<BatchDeleteMeetingsResult> => {
      const ids = z.array(SAFE_ID_SCHEMA).max(200).parse(rawMeetingIds);
      if (!controller) {
        return { deletedIds: [], skippedIds: ids };
      }
      const deletedIds: string[] = [];
      const skippedIds: string[] = [];
      for (const id of new Set(ids)) {
        const res = await controller.deleteMeeting(id);
        if (res.deleted) deletedIds.push(id);
        else skippedIds.push(id);
      }
      return { deletedIds, skippedIds };
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_PICK_MEDIA_FILES,
    async (): Promise<PickedMediaFileInfo[]> => {
      const result = await dialog.showOpenDialog({
        title: '选择会议视频或录音文件',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '会议视频与录音', extensions: DIALOG_MEDIA_EXTENSIONS },
          { name: '视频文件', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'] },
          { name: '音频文件', extensions: ['m4a', 'mp3', 'wav', 'aac', 'flac', 'ogg', 'wma', 'opus'] },
        ],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return [];
      }
      const inspected = await inspectLocalMediaFiles(result.filePaths, {
        isPackaged: app.isPackaged,
      });
      return inspected.files;
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_INSPECT_MEDIA_FILES,
    async (_evt, rawPaths: string[]): Promise<InspectMediaFilesResult> => {
      const paths = z.array(z.string().trim().min(1).max(2_048)).max(50).parse(rawPaths);
      return inspectLocalMediaFiles(paths, { isPackaged: app.isPackaged });
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_IMPORT_MEDIA,
    async (_evt, rawInput: ImportMediaInput): Promise<ImportMediaResult> => {
      const parsed = z
        .object({
          items: z
            .array(
              z.object({
                filePath: z.string().trim().min(1).max(2_048),
                title: z.string().trim().max(120).optional(),
              }),
            )
            .min(1)
            .max(50),
            options: z
              .object({
                templateId: SAFE_ID_SCHEMA.optional(),
                extractKeyframes: z.boolean().optional(),
                enableDiarization: z.boolean().optional(),
                expectedSpeakers: z.number().int().min(0).max(12).nullable().optional(),
                autoAnalyze: z.boolean().optional(),
                keepSourceVideo: z.boolean().optional(),
              })
              .optional(),
        })
        .parse(rawInput);

      const storageRoot = controller?.getSettings().storageRoot ?? defaultStorageRoot;
      const importAbort = new AbortController();
      activeImportControllers.add(importAbort);
      try {
        return await importLocalMediaFiles(parsed, {
          db,
          storageRoot,
          pipelineRunner: runner,
          isAsrConfigured: () => asrProviderService?.isAsrConfigured() ?? false,
          isPackaged: app.isPackaged,
          signal: importAbort.signal,
          onProgress: (progressEvt) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send(IPC_CHANNELS.MEETINGS_IMPORT_PROGRESS, progressEvt);
            }
          },
        });
      } finally {
        activeImportControllers.delete(importAbort);
      }
    },
  );

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_OPEN_DIR, async (_evt, meetingId: string) => {
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    if (!controller) return { opened: false };
    const dir = controller.resolveMeetingDir(validId);
    if (!dir) return { opened: false };
    const err = await shell.openPath(dir);
    return { opened: err === '' };
  });

  guardedIpc.handle(IPC_CHANNELS.MEETINGS_GET_MEDIA_URLS, (_evt, meetingId: string) => {
    const validId = SAFE_ID_SCHEMA.parse(meetingId);
    if (!controller) return null;
    return controller.getMeetingMediaUrls(validId);
  });

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_RENAME_SPEAKER,
    (_evt, speakerId: string, displayName: string): SpeakerMutationResult | void => {
      if (!dbAdapter) return;
      const validSpeakerId = SAFE_ID_SCHEMA.parse(speakerId);
      const validName = z.string().trim().min(1).max(64).parse(displayName);
      dbAdapter.renameSpeaker(validSpeakerId, validName);
      return readSpeakerMutationResult(validSpeakerId) ?? undefined;
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_MERGE_SPEAKER,
    (_evt, sourceSpeakerId: string, targetSpeakerKey: string): SpeakerMutationResult | void => {
      if (!dbAdapter) return;
      const validSourceId = SAFE_ID_SCHEMA.parse(sourceSpeakerId);
      const validTargetKey = SAFE_ID_SCHEMA.parse(targetSpeakerKey);
      dbAdapter.mergeSpeaker(validSourceId, validTargetKey);
      return readSpeakerMutationResult(validSourceId) ?? undefined;
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_UNMERGE_SPEAKER,
    (_evt, speakerId: string): SpeakerMutationResult | void => {
      if (!dbAdapter) return;
      const validSpeakerId = SAFE_ID_SCHEMA.parse(speakerId);
      dbAdapter.unmergeSpeaker(validSpeakerId);
      return readSpeakerMutationResult(validSpeakerId) ?? undefined;
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_UPDATE_SEGMENT_TEXT,
    (_evt, segmentId: string, editedText: string | null) => {
      if (!dbAdapter) return null;
      const validSegmentId = SAFE_ID_SCHEMA.parse(segmentId);
      const validText = z.string().max(16_000).nullable().parse(editedText);
      return dbAdapter.updateSegmentEditedText(validSegmentId, validText);
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.MEETINGS_PROOFREAD_TRANSCRIPT,
    async (
      _evt,
      meetingId: string,
      rawOptions?: { forceOverwriteEdited?: boolean },
    ): Promise<ProofreadTranscriptResult> => {
      if (!transcriptProofreadService) {
        throw new Error('逐字稿校对服务尚未初始化。');
      }
      const validId = SAFE_ID_SCHEMA.parse(meetingId);
      const opts = z
        .object({ forceOverwriteEdited: z.boolean().optional() })
        .optional()
        .parse(rawOptions);
      const res = await transcriptProofreadService.proofreadMeeting(validId, {
        forceOverwriteEdited: opts?.forceOverwriteEdited,
      });
      return {
        updatedCount: res.updatedCount,
        totalSegments: res.totalSegments,
        modelUsed: res.modelUsed,
        detail: buildMeetingDetailBundle(validId),
      };
    },
  );

  guardedIpc.handle(IPC_CHANNELS.DETECTION_LIST_RULES, () => dbAdapter?.listDetectionRules() ?? []);

  guardedIpc.handle(
    IPC_CHANNELS.DETECTION_UPSERT_RULE,
    (_evt, rawInput: DetectionRuleUpsertInput) => {
      if (!dbAdapter) throw new Error('Database not initialized.');
      const input = DetectionRuleUpsertSchema.parse(rawInput);
      return dbAdapter.upsertDetectionRule(input);
    },
  );

  guardedIpc.handle(
    IPC_CHANNELS.DETECTION_TOGGLE_RULE,
    (_evt, ruleId: string, isEnabled: boolean) => {
      if (!dbAdapter) return null;
      const validRuleId = SAFE_ID_SCHEMA.parse(ruleId);
      const validEnabled = z.boolean().parse(isEnabled);
      return dbAdapter.toggleDetectionRule(validRuleId, validEnabled);
    },
  );

  guardedIpc.handle(IPC_CHANNELS.DETECTION_DELETE_RULE, (_evt, ruleId: string) => {
    const validRuleId = SAFE_ID_SCHEMA.parse(ruleId);
    if (!dbAdapter) return { deleted: false };
    const res = dbAdapter.deleteDetectionRule(validRuleId);
    return { deleted: res.deleted };
  });

  guardedIpc.handle(IPC_CHANNELS.DETECTION_LIST_LIVE_SOURCES, () => {
    if (!controller) return [];
    return controller.listLiveSources();
  });
}

// -----------------------------------------------------------------------------
// App Bootstrap
// -----------------------------------------------------------------------------

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showOrFocusMainWindow();
  });

  app.whenReady().then(async () => {
    // Default storage inside userData/meetings (NOT ~/Documents, which triggers macOS TCC prompts).
    const userDataDir = app.getPath('userData');
    defaultStorageRoot = join(userDataDir, 'meetings');
    mkdirSync(defaultStorageRoot, { recursive: true });

    const logsDir = join(userDataDir, 'logs');
    diagnosticLogger = initDiagnosticLogger(logsDir);
    const silentLaunch = isSilentLoginLaunch();
    diagnosticLogger.info('Main', 'MeetMind starting', {
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      storageRoot: defaultStorageRoot,
      logsDir,
      silentLaunch,
    });

    // Initialize SecretVault strictly AFTER app.whenReady() (#5 P0-1).
    secretVault = new SecretVault({
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      getSelectedStorageBackend: () =>
        typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'platform_default',
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (buf) => safeStorage.decryptString(buf),
    });

    const dbPath = join(userDataDir, 'meetmind.db');
    dbAdapter = new DbAdapter(dbPath);
    dbAdapter.seedBuiltins();
    dbAdapter.recoverCrashedJobs();

    llmRouter = new LlmRouter(undefined, { dnsLookup });
    llmRepo = new LlmRepository(dbAdapter);
    const packagedBundledModelsRoot = process.resourcesPath
      ? join(process.resourcesPath, 'models')
      : null;
    const devBundledModelsCandidates = [
      join(app.getAppPath(), 'resources', 'models'),
      resolve(__dirname, '../../resources/models'),
    ];
    const bundledModelsRoot =
      app.isPackaged && packagedBundledModelsRoot
        ? packagedBundledModelsRoot
        : devBundledModelsCandidates.find((dir) => existsSync(dir)) ??
          packagedBundledModelsRoot ??
          devBundledModelsCandidates[0];
    diagnosticLogger.info('Main', 'Resolved model roots', {
      modelsRoot: join(userDataDir, 'models'),
      bundledModelsRoot,
    });
    modelDownloader = new ModelDownloader({
      modelsRoot: join(userDataDir, 'models'),
      bundledModelsRoot,
      dnsLookup,
      onProgress: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.ASR_MODEL_DOWNLOAD_PROGRESS, event);
        }
        if (event.status === 'installed' && controller) {
          broadcastStatusSnapshot(controller.getStatusSnapshot());
        }
      },
    });
    const activeDownloader = modelDownloader;
    asrProviderService = new AsrProviderService({
      db: dbAdapter,
      vault: secretVault,
      dnsLookup,
      getLocalModelInstalled: (modelId) => activeDownloader.isModelInstalled(modelId),
      isLocalEngineAvailable: () => isLocalSherpaEngineAvailable(),
    });
    localAsrWorkerClient = new LocalAsrWorkerClient();
    const activeAsrSvc = asrProviderService;
    const activeDb = dbAdapter;
    const getAllowAutoFailover = (): boolean => Boolean(activeDb.getAppSettings().allowAutoFailover);
    llmProviderService = new LlmProviderService({
      db: dbAdapter,
      vault: secretVault,
      llmRepo,
      router: llmRouter,
      dnsLookup,
      getAllowAutoFailover,
      onProviderSaved: (saved) => {
        activeAsrSvc.syncLinkedAsrProviderForLlm(saved);
        if (controller) {
          broadcastStatusSnapshot(controller.getStatusSnapshot());
        }
      },
      onProviderDeleted: (providerId) => {
        activeAsrSvc.handleLlmProviderDeleted(providerId);
        if (controller) {
          broadcastStatusSnapshot(controller.getStatusSnapshot());
        }
      },
    });
    cloudAsrClient = new CloudAsrClient({
      dnsLookup,
      isPackaged: app.isPackaged,
    });
    const keyframeTranscoder = new FfmpegKeyframeTranscoder({
      isPackaged: app.isPackaged,
    });

    const getGlossaryTerms = (): string[] => activeAsrSvc.getSettings().glossaryTerms;
    summaryService = new SummaryService({
      db: dbAdapter,
      providerService: llmProviderService,
      llmRepo,
      router: llmRouter,
      keyframeTranscoder,
      getStorageRoot: () => controller?.getSettings().storageRoot ?? defaultStorageRoot,
      hasKeyframeTranscoder: () => Boolean(resolveFfmpegBinary({ isPackaged: app.isPackaged })),
      getAllowAutoFailover,
      getGlossaryTerms,
      emitStreamEvent: (evt) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.SUMMARY_STREAM, evt);
        }
      },
    });
    transcriptProofreadService = new TranscriptProofreadService({
      db: dbAdapter,
      providerService: llmProviderService,
      router: llmRouter,
      getAllowAutoFailover,
      getGlossaryTerms,
    });

    pipelineRunner = new PipelineRunner({
      db: dbAdapter,
      getStorageRoot: () => controller?.getSettings().storageRoot ?? defaultStorageRoot,
      getDetectorState: () => controller?.getDetectorState() ?? 'IDLE',
      getAutomationPolicy: () => {
        const s = asrProviderService!.getSettings();
        const llmReady = llmProviderService!.getReadinessInfo().llmReady;
        return {
          autoProcessAfterRecording: s.autoProcessAfterRecording,
          autoProcessRecovered: s.autoProcessRecovered,
          autoSummarizeAfterAsr: s.autoSummarizeAfterAsr,
          isAsrConfigured: asrProviderService!.isAsrConfigured(),
          isLlmConfigured: llmReady,
          useLocalDiarization: Boolean(
            s.enableSpeakerDiarization &&
              activeDownloader.resolveCamppPath() &&
              isLocalSherpaEngineAvailable(),
          ),
          useLocalAsr: s.mode === 'local_sherpa',
        };
      },
      onProgress: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.PIPELINE_PROGRESS, event);
        }
      },
    });

    registerM1PipelineExecutors({
      runner: pipelineRunner,
      db: dbAdapter,
      asrProviderService,
      cloudAsrClient,
      echoSuppressor: new GccPhatGateSuppressor(),
      modelDownloader: activeDownloader,
      localAsrWorkerClient,
      isLocalEngineAvailable: () => isLocalSherpaEngineAvailable(),
      proofreadMeeting: async (meetingId, signal) => {
        if (!transcriptProofreadService) return;
        await transcriptProofreadService.proofreadMeeting(meetingId, { signal });
      },
    });
    pipelineRunner.registerExecutor(
      'keyframe_extract',
      createKeyframeExtractExecutor(dbAdapter, {
        isPackaged: app.isPackaged,
        autoPruneStaticVideo: true,
      }),
    );
    pipelineRunner.registerExecutor(
      'summarize',
      summaryService.createSummarizeStageExecutor(),
    );

    controller = new RecordingController({
      db: dbAdapter,
      defaultStorageRoot,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
      ownPid: process.pid,
      onStatusChanged: (snapshot) => broadcastStatusSnapshot(snapshot),
      onShowHud: () => {
        // Standalone HUD is user-triggered only (Tray menu or Cmd+Shift+M).
      },
      onHideHud: () => {
        hudWindow?.hide();
      },
      getVaultStatus: () => {
        const s = secretVault?.getStatus();
        return {
          encryptedPersistentStorage: s?.encryptedPersistentStorage ?? false,
          warning: s?.warning ?? null,
        };
      },
      getAsrSettings: () => asrProviderService!.getSettings(),
      onMeetingFinalized: (payload) => {
        pipelineRunner?.onMeetingFinalized(payload);
      },
      hostPermissions: createElectronHostPermissionProbe({
        isPackaged: app.isPackaged,
        systemPreferences,
        desktopCapturer,
        logger: diagnosticLogger?.asConsoleLike('Permissions'),
      }),
      logger: diagnosticLogger ?? undefined,
    });

    registerMediaProtocol();
    registerIpcHandlers();
    createApplicationMenu();
    createTray();
    mainWindow = createMainWindow(!silentLaunch);
    hudWindow = createHudWindow();

    await controller.initialize();
    pipelineRunner.start();
    retentionScheduler = new RetentionScheduler({
      db: dbAdapter,
      getStorageRoot: () => controller?.getSettings().storageRoot ?? defaultStorageRoot,
      getRetentionDays: () => controller?.getSettings().videoRetentionDays ?? 30,
    });
    retentionScheduler.start();
    registerGlobalShortcuts(controller.getSettings().globalShortcut);

    // Immediately flush/stop active capture before OS sleep (#7 P1-7).
    powerMonitor.on('suspend', () => {
      void controller?.handleSystemSuspend();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      } else {
        showOrFocusMainWindow();
      }
    });
  });

  app.on('before-quit', (event) => {
    if (isShuttingDownForQuit || (!controller && !pipelineRunner && activeImportControllers.size === 0)) {
      return;
    }
    isShuttingDownForQuit = true;
    event.preventDefault();
    for (const importCtrl of activeImportControllers) {
      importCtrl.abort('APP_QUIT');
    }
    activeImportControllers.clear();
    const stops: Array<Promise<void>> = [];
    retentionScheduler?.stop();
    localAsrWorkerClient?.shutdown();
    if (pipelineRunner) stops.push(pipelineRunner.stop());
    if (controller) stops.push(controller.shutdown());

    let quitTimer: NodeJS.Timeout | null = null;
    const timeoutGuard = new Promise<void>((resolveTimeout) => {
      quitTimer = setTimeout(() => {
        diagnosticLogger?.warn('Main', 'before-quit shutdown timed out; forcing app.quit()', {
          timeoutMs: BEFORE_QUIT_TIMEOUT_MS,
        });
        resolveTimeout();
      }, BEFORE_QUIT_TIMEOUT_MS);
      quitTimer.unref();
    });

    void Promise.race([Promise.allSettled(stops), timeoutGuard]).finally(() => {
      if (quitTimer) clearTimeout(quitTimer);
      app.quit();
    });
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    dbAdapter?.close();
    dbAdapter = null;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
