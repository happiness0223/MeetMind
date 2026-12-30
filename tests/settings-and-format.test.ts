import { describe, expect, it } from 'vitest';
import type { PermissionStatus } from '@shared/types/capture-protocol';
import type { MeetingRecord } from '@shared/types/meeting';
import {
  formatContextWindow,
  formatShortcutDisplay,
  getKeyStatusMeta,
  groupMeetingsByDate,
  hasMissingPermissionsForMode,
  normalizeSettingsSection,
} from '../src/renderer/src/utils/format';

function makeMeeting(id: string, startedAt: number, status: MeetingRecord['status'] = 'ready'): MeetingRecord {
  return {
    id,
    title: id,
    appBundleId: null,
    appName: '腾讯会议',
    captureMode: 'audio_only',
    status,
    startedAt,
    endedAt: startedAt + 60_000,
    durationMs: 60_000,
    mediaDir: id,
    manifestRelPath: null,
    videoRelPath: null,
    micAudioRelPath: null,
    sysAudioRelPath: null,
    videoPurgedAt: null,
    keepVideoForever: false,
    echoSuppressionEnabled: true,
    asrEngine: null,
    speakerRevision: 1,
    createdAt: startedAt,
    updatedAt: startedAt,
  };
}

describe('Renderer settings routing & formatting helpers', () => {
  it('normalizes primary and legacy SettingsSection keys into the 4 DSH tabs', () => {
    expect(normalizeSettingsSection('general')).toBe('general');
    expect(normalizeSettingsSection('permissions')).toBe('general');
    expect(normalizeSettingsSection('models')).toBe('models');
    expect(normalizeSettingsSection('ai')).toBe('models');
    expect(normalizeSettingsSection('transcription')).toBe('models');
    expect(normalizeSettingsSection('recording')).toBe('recording');
    expect(normalizeSettingsSection('detection')).toBe('recording');
    expect(normalizeSettingsSection('templates')).toBe('templates');
  });

  it('groups meetings cleanly into 进行中 / 今天 / 昨天 / 更早', () => {
    const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 11, 29, 10, 0, 0).getTime();
    const yesterdayTs = new Date(2026, 11, 28, 18, 0, 0).getTime();
    const earlierTs = new Date(2026, 11, 20, 9, 0, 0).getTime();

    const groups = groupMeetingsByDate(
      [
        makeMeeting('m-live', todayTs, 'recording'),
        makeMeeting('m-today', todayTs),
        makeMeeting('m-yday', yesterdayTs),
        makeMeeting('m-old', earlierTs),
      ],
      'm-live',
      now,
    );

    expect(groups.map((g) => g.label)).toEqual(['进行中', '今天', '昨天', '更早']);
    expect(groups[0].items.map((m) => m.id)).toEqual(['m-live']);
    expect(groups[1].items.map((m) => m.id)).toEqual(['m-today']);
    expect(groups[2].items.map((m) => m.id)).toEqual(['m-yday']);
    expect(groups[3].items.map((m) => m.id)).toEqual(['m-old']);
  });

  it('formats shortcuts per platform (macOS Cmd vs Windows/Linux Ctrl)', () => {
    expect(formatShortcutDisplay('CommandOrControl+Shift+R', 'darwin')).toBe('Cmd+Shift+R');
    expect(formatShortcutDisplay('CommandOrControl+Shift+R', 'win32')).toBe('Ctrl+Shift+R');
    expect(formatShortcutDisplay('CommandOrControl+,', 'linux')).toBe('Ctrl+,');
  });

  it('distinguishes audio_only vs video_audio permission readiness accurately', () => {
    const audioReadyPerms: PermissionStatus = {
      microphone: 'granted',
      systemAudio: 'granted',
      screenRecording: 'denied',
      platformNotes: [],
    };
    expect(hasMissingPermissionsForMode(audioReadyPerms, 'audio_only')).toBe(false);
    expect(hasMissingPermissionsForMode(audioReadyPerms, 'video_audio')).toBe(true);
  });

  it('derives accurate key status badges including linked LLM reuse and unreadable keys', () => {
    expect(
      getKeyStatusMeta({
        keyStatus: 'key_unreadable',
        hasApiKey: false,
        apiKeyMasked: null,
      }).tone,
    ).toBe('danger');

    expect(
      getKeyStatusMeta({
        keyStatus: 'unset',
        hasApiKey: false,
        apiKeyMasked: null,
        linkedLabel: '硅基流动',
      }),
    ).toEqual({ label: '复用 · 硅基流动', tone: 'ok' });

    expect(
      getKeyStatusMeta({
        keyStatus: 'unset',
        hasApiKey: false,
        apiKeyMasked: null,
        isLocal: true,
      }),
    ).toEqual({ label: '免 Key', tone: 'neutral' });
  });

  it('formats context window sizes cleanly', () => {
    expect(formatContextWindow(32_768)).toBe('33K');
    expect(formatContextWindow(128_000)).toBe('128K');
    expect(formatContextWindow(1_000_000)).toBe('1M');
  });
});
