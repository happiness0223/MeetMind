import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { PermissionStatus } from '@shared/types/capture-protocol';
import type { RecordingSettings } from '@shared/types/detection';
import type {
  AppStatusSnapshot,
  PrimarySettingsSection,
  SettingsSection,
} from '@shared/types/ipc';
import type { CaptureMode } from '@shared/types/meeting';
import { useLiveRecordingTimer } from '../hooks/useLiveRecordingTimer';
import {
  hasMissingPermissions,
  isActiveRecordingState,
  normalizeSettingsSection,
} from '../utils/format';
import {
  applyThemePreference,
  getStoredThemePreference,
  resolveTheme,
  type ResolvedTheme,
  type ThemePreference,
} from '../utils/theme';

export type ToastTone = 'info' | 'ok' | 'warn' | 'danger';

export interface ToastItem {
  id: number;
  text: string;
  tone: ToastTone;
}

export interface AppContextValue {
  status: AppStatusSnapshot | null;
  permissions: PermissionStatus | null;
  liveDurationMs: number;
  themePref: ThemePreference;
  resolvedTheme: ResolvedTheme;
  settingsOpen: boolean;
  settingsSection: PrimarySettingsSection;
  sidebarCollapsed: boolean;
  quickMode: CaptureMode;
  recordingActionBusy: string | null;
  isRecording: boolean;
  isFinalizing: boolean;
  needsPermAttention: boolean;
  needsAiAttention: boolean;
  toasts: readonly ToastItem[];

  setThemePref: (pref: ThemePreference) => void;
  refreshStatus: () => void;
  refreshPermissions: (forceRefresh?: boolean) => Promise<PermissionStatus | null>;
  setPermissions: (perms: PermissionStatus) => void;
  setPermissionsBusy: (busy: boolean) => void;

  openMeetings: () => void;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  toggleSettings: (section?: SettingsSection) => void;
  setSettingsSection: (section: PrimarySettingsSection) => void;
  toggleSidebar: () => void;
  registerModalLayer: () => () => void;

  setQuickMode: (mode: CaptureMode) => void;
  startRecording: (mode?: CaptureMode) => Promise<boolean>;
  stopRecording: () => Promise<boolean>;
  cancelRecording: () => Promise<boolean>;
  switchToAudioOnly: () => Promise<boolean>;
  updateRecordingSettings: (
    patch: Partial<RecordingSettings>,
    notice?: string,
  ) => Promise<RecordingSettings | null>;
  openStorageDir: () => Promise<void>;
  showHud: () => void;

  pushToast: (text: string, tone?: ToastTone) => void;
  dismissToast: (id: number) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AppStatusSnapshot | null>(null);
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null);
  const [themePref, setThemePrefState] = useState<ThemePreference>(() =>
    getStoredThemePreference(),
  );
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(getStoredThemePreference()),
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<PrimarySettingsSection>('models');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [quickMode, setQuickModeState] = useState<CaptureMode>('video_audio');
  const [recordingActionBusy, setRecordingActionBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const liveDurationMs = useLiveRecordingTimer(status);
  const detectorState = status?.detectorState ?? 'IDLE';
  const isRecording = isActiveRecordingState(detectorState);
  const isFinalizing = detectorState === 'FINALIZING';
  const needsPermAttention = hasMissingPermissions(permissions);
  const needsAiAttention =
    status?.readiness != null && (!status.readiness.asrReady || !status.readiness.llmReady);

  const settingsOpenRef = useRef(settingsOpen);
  const modalCountRef = useRef(0);
  const hasOpenedSettingsRef = useRef(false);
  const missingPermsRef = useRef(needsPermAttention);
  const permissionsBusyRef = useRef(false);
  const recordingActionBusyRef = useRef(false);
  const statusSeqRef = useRef(0);
  const lastPermRefreshMsgRef = useRef<string | null>(null);
  const userPickedModeRef = useRef(false);
  const nextToastIdRef = useRef(1);
  const toastTimersRef = useRef(new Map<number, number>());

  settingsOpenRef.current = settingsOpen;
  missingPermsRef.current = needsPermAttention;

  const setThemePref = useCallback((pref: ThemePreference) => {
    setThemePrefState(pref);
    setResolvedTheme(applyThemePreference(pref));
  }, []);

  useEffect(() => {
    const resolved = applyThemePreference(themePref);
    setResolvedTheme(resolved);
    if (themePref !== 'system' || typeof window === 'undefined' || !window.matchMedia) {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      setResolvedTheme(applyThemePreference('system'));
    };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [themePref]);

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer != null) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((text: string, tone: ToastTone = 'info') => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = nextToastIdRef.current++;
    setToasts((prev) => [...prev.slice(-2), { id, text: trimmed, tone }]);
    const timer = window.setTimeout(
      () => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      },
      tone === 'danger' ? 4200 : 2800,
    );
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const refreshStatus = useCallback(() => {
    const seq = ++statusSeqRef.current;
    window.meetmind
      ?.getStatus()
      .then((snap) => {
        if (seq !== statusSeqRef.current) return;
        setStatus(snap);
      })
      .catch(() => undefined);
  }, []);

  const refreshPermissions = useCallback(
    async (forceRefresh = false): Promise<PermissionStatus | null> => {
      if (!window.meetmind) return null;
      try {
        const perms = await window.meetmind.getPermissions(
          forceRefresh ? { forceRefresh: true } : undefined,
        );
        setPermissions(perms);
        return perms;
      } catch {
        return null;
      }
    },
    [],
  );

  const setPermissionsBusy = useCallback((busy: boolean) => {
    permissionsBusyRef.current = busy;
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const openSettings = useCallback((section?: SettingsSection) => {
    if (section) {
      hasOpenedSettingsRef.current = true;
      setSettingsSection(normalizeSettingsSection(section));
      setSettingsOpen(true);
      return;
    }
    if (!hasOpenedSettingsRef.current && missingPermsRef.current) {
      setSettingsSection('general');
    }
    hasOpenedSettingsRef.current = true;
    setSettingsOpen(true);
  }, []);

  const toggleSettings = useCallback(
    (section?: SettingsSection) => {
      if (section) {
        hasOpenedSettingsRef.current = true;
        setSettingsSection(normalizeSettingsSection(section));
        setSettingsOpen(true);
        return;
      }
      if (settingsOpenRef.current) {
        setSettingsOpen(false);
      } else {
        openSettings();
      }
    },
    [openSettings],
  );

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => !prev);
  }, []);

  const registerModalLayer = useCallback(() => {
    modalCountRef.current += 1;
    return () => {
      modalCountRef.current = Math.max(0, modalCountRef.current - 1);
    };
  }, []);

  useEffect(() => {
    refreshStatus();
    void refreshPermissions(false);

    const unsubStatus = window.meetmind?.onStatusChanged((snapshot) => {
      // Advance seq so any older in-flight getStatus() response cannot overwrite a newer push.
      statusSeqRef.current += 1;
      setStatus(snapshot);
    });
    const unsubToggleSettings = window.meetmind?.onToggleSettings((section) => {
      toggleSettings(section);
    });

    return () => {
      unsubStatus?.();
      unsubToggleSettings?.();
    };
  }, [refreshStatus, refreshPermissions, toggleSettings]);

  useEffect(() => {
    const onFocus = () => {
      if (permissionsBusyRef.current) return;
      void refreshPermissions(false);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshPermissions]);

  useEffect(() => {
    if (!settingsOpen || permissionsBusyRef.current) return;
    void refreshPermissions(false);
  }, [settingsOpen, refreshPermissions]);

  const permissionNoticeText =
    [status?.helperError, status?.telemetry?.lastWarning]
      .find(
        (msg): msg is string =>
          typeof msg === 'string' &&
          msg.length > 0 &&
          (msg.includes('PERMISSION_DENIED') || msg.includes('屏幕录制权限')),
      ) ?? null;

  useEffect(() => {
    if (!permissionNoticeText) {
      lastPermRefreshMsgRef.current = null;
      return;
    }
    if (lastPermRefreshMsgRef.current === permissionNoticeText) return;
    lastPermRefreshMsgRef.current = permissionNoticeText;
    if (permissionsBusyRef.current) return;
    void refreshPermissions(false);
  }, [permissionNoticeText, refreshPermissions]);

  useEffect(() => {
    if (!userPickedModeRef.current && status?.settings?.defaultCaptureMode) {
      setQuickModeState(status.settings.defaultCaptureMode);
    }
  }, [status?.settings?.defaultCaptureMode]);

  // Global shortcuts: Cmd/Ctrl+E (sidebar), Cmd/Ctrl+, (settings), Esc (close settings modal)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        if (e.key.toLowerCase() === 'e') {
          e.preventDefault();
          toggleSidebar();
          return;
        }
        if (e.key === ',') {
          e.preventDefault();
          toggleSettings();
          return;
        }
      }
      if (e.key === 'Escape' && !e.defaultPrevented && modalCountRef.current === 0) {
        if (settingsOpenRef.current) {
          setSettingsOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleSidebar, toggleSettings]);

  const setQuickMode = useCallback((mode: CaptureMode) => {
    userPickedModeRef.current = true;
    setQuickModeState(mode);
  }, []);

  const startRecording = useCallback(
    async (mode?: CaptureMode): Promise<boolean> => {
      if (recordingActionBusyRef.current || !window.meetmind) return false;
      const targetMode = mode ?? quickMode;
      userPickedModeRef.current = true;
      setQuickModeState(targetMode);
      recordingActionBusyRef.current = true;
      setRecordingActionBusy(`start-${targetMode}`);
      try {
        const res = await window.meetmind.startManualRecording(targetMode);
        refreshStatus();
        if (!res.ok) {
          pushToast('未能启动录制，请检查采集助手与系统权限', 'warn');
          return false;
        }
        return true;
      } catch (err) {
        pushToast(
          err instanceof Error ? `启动录制失败：${err.message}` : '启动录制失败',
          'danger',
        );
        return false;
      } finally {
        recordingActionBusyRef.current = false;
        setRecordingActionBusy(null);
      }
    },
    [quickMode, refreshStatus, pushToast],
  );

  const stopRecording = useCallback(async (): Promise<boolean> => {
    if (recordingActionBusyRef.current || !window.meetmind) return false;
    recordingActionBusyRef.current = true;
    setRecordingActionBusy('stop');
    try {
      const res = await window.meetmind.stopRecording();
      refreshStatus();
      if (!res.ok) {
        pushToast('未能停止录制，请稍后重试', 'warn');
        return false;
      }
      pushToast('录制已保存', 'ok');
      return true;
    } catch (err) {
      pushToast(
        err instanceof Error ? `停止录制失败：${err.message}` : '停止录制失败',
        'danger',
      );
      return false;
    } finally {
      recordingActionBusyRef.current = false;
      setRecordingActionBusy(null);
    }
  }, [refreshStatus, pushToast]);

  const cancelRecording = useCallback(async (): Promise<boolean> => {
    if (recordingActionBusyRef.current || !window.meetmind) return false;
    recordingActionBusyRef.current = true;
    setRecordingActionBusy('cancel');
    try {
      const res = await window.meetmind.cancelActiveRecording();
      refreshStatus();
      if (!res.ok) {
        pushToast('未能取消本次录制，请稍后重试', 'warn');
        return false;
      }
      pushToast('已取消并放弃本次录制', 'info');
      return true;
    } catch (err) {
      pushToast(
        err instanceof Error ? `取消录制失败：${err.message}` : '取消录制失败',
        'danger',
      );
      return false;
    } finally {
      recordingActionBusyRef.current = false;
      setRecordingActionBusy(null);
    }
  }, [refreshStatus, pushToast]);

  const switchToAudioOnly = useCallback(async (): Promise<boolean> => {
    if (recordingActionBusyRef.current || !window.meetmind) return false;
    recordingActionBusyRef.current = true;
    setRecordingActionBusy('switch');
    try {
      const res = await window.meetmind.switchToAudioOnly();
      refreshStatus();
      if (res.ok) {
        pushToast('已切换为仅双轨录音', 'ok');
        return true;
      }
      pushToast('未能切换为仅录音模式', 'warn');
      return false;
    } catch (err) {
      pushToast(
        err instanceof Error ? `切换仅录音失败：${err.message}` : '切换仅录音失败',
        'danger',
      );
      return false;
    } finally {
      recordingActionBusyRef.current = false;
      setRecordingActionBusy(null);
    }
  }, [refreshStatus, pushToast]);

  const updateRecordingSettings = useCallback(
    async (
      patch: Partial<RecordingSettings>,
      notice?: string,
    ): Promise<RecordingSettings | null> => {
      if (!window.meetmind) return null;
      try {
        const updated = await window.meetmind.updateSettings(patch);
        refreshStatus();
        if (notice) pushToast(notice, 'ok');
        return updated;
      } catch (err) {
        pushToast(
          err instanceof Error ? `保存设置失败：${err.message}` : '保存设置失败',
          'danger',
        );
        return null;
      }
    },
    [refreshStatus, pushToast],
  );

  const openStorageDir = useCallback(async () => {
    if (!window.meetmind?.openStorageDir) return;
    try {
      const res = await window.meetmind.openStorageDir();
      if (!res.opened) pushToast('无法打开数据目录', 'warn');
    } catch {
      pushToast('无法打开数据目录', 'danger');
    }
  }, [pushToast]);

  const showHud = useCallback(() => {
    void window.meetmind?.setHudVisible(true).catch(() => undefined);
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      status,
      permissions,
      liveDurationMs,
      themePref,
      resolvedTheme,
      settingsOpen,
      settingsSection,
      sidebarCollapsed,
      quickMode,
      recordingActionBusy,
      isRecording,
      isFinalizing,
      needsPermAttention,
      needsAiAttention,
      toasts,
      setThemePref,
      refreshStatus,
      refreshPermissions,
      setPermissions,
      setPermissionsBusy,
      openMeetings: closeSettings,
      openSettings,
      closeSettings,
      toggleSettings,
      setSettingsSection,
      toggleSidebar,
      registerModalLayer,
      setQuickMode,
      startRecording,
      stopRecording,
      cancelRecording,
      switchToAudioOnly,
      updateRecordingSettings,
      openStorageDir,
      showHud,
      pushToast,
      dismissToast,
    }),
    [
      status,
      permissions,
      liveDurationMs,
      themePref,
      resolvedTheme,
      settingsOpen,
      settingsSection,
      sidebarCollapsed,
      quickMode,
      recordingActionBusy,
      isRecording,
      isFinalizing,
      needsPermAttention,
      needsAiAttention,
      toasts,
      setThemePref,
      refreshStatus,
      refreshPermissions,
      setPermissionsBusy,
      closeSettings,
      openSettings,
      toggleSettings,
      toggleSidebar,
      registerModalLayer,
      setQuickMode,
      startRecording,
      stopRecording,
      cancelRecording,
      switchToAudioOnly,
      updateRecordingSettings,
      openStorageDir,
      showHud,
      pushToast,
      dismissToast,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside <AppProvider>.');
  }
  return ctx;
}
