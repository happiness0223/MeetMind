import type { PermissionStatus } from '@shared/types/capture-protocol';
import type { DetectorState } from '@shared/types/detection';
import type { PrimarySettingsSection, SettingsSection } from '@shared/types/ipc';
import type { LlmProtocol, ProviderKeyStatus } from '@shared/types/llm';
import type { CaptureMode, MeetingRecord, MeetingStatus } from '@shared/types/meeting';

export function normalizeSettingsSection(section: SettingsSection): PrimarySettingsSection {
  switch (section) {
    case 'general':
    case 'permissions':
      return 'general';
    case 'models':
    case 'ai':
    case 'transcription':
      return 'models';
    case 'templates':
      return 'templates';
    case 'recording':
    case 'detection':
    default:
      return 'recording';
  }
}

export interface MeetingDateGroup {
  key: 'live' | 'today' | 'yesterday' | 'earlier';
  label: string;
  items: MeetingRecord[];
}

export function groupMeetingsByDate(
  meetings: ReadonlyArray<MeetingRecord>,
  activeMeetingId: string | null,
  nowMs: number = Date.now(),
): MeetingDateGroup[] {
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;

  const live: MeetingRecord[] = [];
  const today: MeetingRecord[] = [];
  const yesterday: MeetingRecord[] = [];
  const earlier: MeetingRecord[] = [];

  for (const m of meetings) {
    if (m.status === 'recording' || (activeMeetingId && m.id === activeMeetingId)) {
      live.push(m);
    } else if (m.startedAt >= startOfToday) {
      today.push(m);
    } else if (m.startedAt >= startOfYesterday) {
      yesterday.push(m);
    } else {
      earlier.push(m);
    }
  }

  const groups: MeetingDateGroup[] = [];
  if (live.length > 0) groups.push({ key: 'live', label: '进行中', items: live });
  if (today.length > 0) groups.push({ key: 'today', label: '今天', items: today });
  if (yesterday.length > 0) groups.push({ key: 'yesterday', label: '昨天', items: yesterday });
  if (earlier.length > 0) groups.push({ key: 'earlier', label: '更早', items: earlier });
  return groups;
}

export function isActiveRecordingState(state?: DetectorState | null): boolean {
  return state === 'RECORDING' || state === 'RECORDING_MANUAL' || state === 'GRACE_WAIT';
}

export function hasMissingPermissions(perms?: PermissionStatus | null): boolean {
  if (!perms) return false;
  return (
    perms.microphone !== 'granted' ||
    perms.systemAudio !== 'granted' ||
    perms.screenRecording !== 'granted'
  );
}

export function hasMissingPermissionsForMode(
  perms: PermissionStatus | null | undefined,
  mode: CaptureMode,
): boolean {
  if (!perms) return false;
  if (mode === 'audio_only') {
    return perms.microphone !== 'granted' || perms.systemAudio !== 'granted';
  }
  return hasMissingPermissions(perms);
}

export function formatProtocolLabel(protocol: LlmProtocol): string {
  switch (protocol) {
    case 'openai_compatible':
      return 'OpenAI 兼容';
    case 'gemini_native':
      return 'Gemini 原生';
    case 'anthropic_native':
      return 'Anthropic 原生';
    default:
      return protocol;
  }
}

export function formatShortcutDisplay(
  shortcut: string | null | undefined,
  platform: 'darwin' | 'win32' | 'linux' = 'darwin',
): string {
  const raw = shortcut?.trim() || 'CommandOrControl+Shift+R';
  if (platform === 'darwin') {
    return raw.replaceAll('CommandOrControl', 'Cmd');
  }
  return raw.replaceAll('CommandOrControl', 'Ctrl');
}

export function formatContextWindow(tokens: number | null | undefined): string {
  if (!tokens || !Number.isFinite(tokens)) return '--';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '--';
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function formatDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatDateTime(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '--';
  const d = new Date(unixMs);
  const now = new Date();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) {
    return `${mo}-${da} ${hh}:${mi}`;
  }
  return `${d.getFullYear()}-${mo}-${da} ${hh}:${mi}`;
}

export function dbToPercent(db: number | null | undefined): number {
  if (db == null || !Number.isFinite(db) || db <= -59.5) return 0;
  const clamped = Math.max(-60, Math.min(0, db));
  return Math.round(((clamped + 60) / 60) * 100);
}

export function formatDb(db: number | null | undefined, active: boolean): string {
  if (!active || db == null || !Number.isFinite(db)) return '--';
  if (db <= -59.5) return '-60dB';
  return `${Math.round(Math.max(-60, Math.min(0, db)))}dB`;
}

export function formatDiskFree(mb: number | null | undefined): string {
  if (mb == null || !Number.isFinite(mb)) return '--';
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

export function getKeyStatusMeta(input: {
  keyStatus: ProviderKeyStatus;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  isLocal?: boolean;
  apiKeyRequired?: boolean;
  linkedLabel?: string | null;
}): { label: string; tone: 'ok' | 'neutral' | 'warn' | 'danger' } {
  if (input.keyStatus === 'key_unreadable') {
    return { label: '密钥不可读', tone: 'danger' };
  }
  if (input.keyStatus === 'memory_only') {
    return {
      label: input.apiKeyMasked ? `仅内存 · ${input.apiKeyMasked}` : '仅内存会话',
      tone: 'warn',
    };
  }
  if (input.hasApiKey) {
    return { label: input.apiKeyMasked || '已加密存储', tone: 'ok' };
  }
  if (input.linkedLabel) {
    return { label: `复用 · ${input.linkedLabel}`, tone: 'ok' };
  }
  if (input.isLocal || input.apiKeyRequired === false) {
    return { label: '免 Key', tone: 'neutral' };
  }
  return { label: '未配置 Key', tone: 'warn' };
}

export function getDetectorStateMeta(state?: DetectorState | null): {
  label: string;
  tone: 'idle' | 'detecting' | 'recording' | 'grace' | 'finalizing' | 'cooldown';
} {
  switch (state) {
    case 'RECORDING':
      return { label: '自动录制', tone: 'recording' };
    case 'RECORDING_MANUAL':
      return { label: '手动录制', tone: 'recording' };
    case 'GRACE_WAIT':
      return { label: '宽限等待', tone: 'grace' };
    case 'DETECTING':
      return { label: '检测中', tone: 'detecting' };
    case 'FINALIZING':
      return { label: '保存中', tone: 'finalizing' };
    case 'COOLDOWN':
      return { label: '冷却中', tone: 'cooldown' };
    case 'IDLE':
    default:
      return { label: '待机监听', tone: 'idle' };
  }
}

export function getCaptureModeLabel(
  mode: CaptureMode | null | undefined,
  compact = false,
): string {
  if (mode === 'video_audio') return compact ? '音视频' : '录屏 + 录音';
  if (mode === 'audio_only') return compact ? '仅录音' : '仅双轨录音';
  return '--';
}

export function getMeetingStatusMeta(status: MeetingStatus): {
  label: string;
  tone: 'recording' | 'processing' | 'ok' | 'warn' | 'danger' | 'neutral';
} {
  switch (status) {
    case 'recording':
      return { label: '录制中', tone: 'recording' };
    case 'processing':
      return { label: '整理中', tone: 'processing' };
    case 'ready':
      return { label: '已就绪', tone: 'ok' };
    case 'interrupted_recovered':
      return { label: '异常恢复', tone: 'warn' };
    case 'failed':
      return { label: '处理失败', tone: 'danger' };
    case 'discarded':
    default:
      return { label: '已丢弃', tone: 'neutral' };
  }
}
