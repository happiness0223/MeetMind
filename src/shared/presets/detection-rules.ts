import type { DetectionRule } from '../types/detection';

/**
 * Audited built-in detection rules (#7 capture-auditor P0-1).
 * Uses multi-bundle / process-tree arrays (case-insensitive on Windows).
 * Tencent Meeting is P0; DingTalk (including nested DingMeeting.app) is P1.
 */
export const BUILTIN_DETECTION_RULES: readonly Omit<DetectionRule, 'createdAt' | 'updatedAt'>[] = [
  {
    id: 'rule-tencent-meeting-mac',
    name: '腾讯会议（P0 · macOS）',
    platform: 'macos',
    bundleOrProcessList: [
      'com.tencent.meeting',
      'com.tencent.wemeet',
      'com.tencent.voov',
    ],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 10,
    isBuiltin: true,
    isEnabled: true,
    notes: '零权限检测：基于 CoreAudio 进程音频 IO + 可见主窗口结构融合。',
  },
  {
    id: 'rule-tencent-meeting-win',
    name: '腾讯会议（P0 · Windows）',
    platform: 'windows',
    bundleOrProcessList: ['WeMeetApp.exe'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 10,
    isBuiltin: true,
    isEnabled: true,
    notes: '基于 WASAPI 进程树活跃会话检测（忽略进程名大小写）。',
  },
  {
    id: 'rule-dingtalk-mac',
    name: '钉钉会议（P1 · macOS）',
    platform: 'macos',
    bundleOrProcessList: [
      '5ZSL2CJU2T.com.dingtalk.meeting',
      'com.alibaba.DingTalkMac',
      '5ZSL2CJU2T.com.dingtalk.meetingbuddy',
    ],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 20,
    isBuiltin: true,
    isEnabled: true,
    notes: '实测钉钉会议运行于嵌套子包 DingMeeting.app（5ZSL2CJU2T.com.dingtalk.meeting），可与 IM 主包精准区分。',
  },
  {
    id: 'rule-dingtalk-win',
    name: '钉钉会议（P1 · Windows）',
    platform: 'windows',
    bundleOrProcessList: ['DingTalk.exe', 'DingMeeting.exe'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 20,
    isBuiltin: true,
    isEnabled: true,
    notes: '同时覆盖钉钉主进程与独立会议子进程 DingMeeting.exe。',
  },
  {
    id: 'rule-feishu-mac',
    name: '飞书会议（macOS）',
    platform: 'macos',
    bundleOrProcessList: [
      'com.electron.lark',
      'com.electron.lark.helper',
      'com.bytedance.feishu',
    ],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 30,
    isBuiltin: true,
    isEnabled: true,
    notes: '飞书 WebRTC 音频运行于 Helper 子进程，需按进程树匹配。',
  },
  {
    id: 'rule-feishu-win',
    name: '飞书会议（Windows）',
    platform: 'windows',
    bundleOrProcessList: ['Feishu.exe', 'Lark.exe'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 30,
    isBuiltin: true,
    isEnabled: true,
  },
  {
    id: 'rule-wecom-mac',
    name: '企业微信（macOS）',
    platform: 'macos',
    bundleOrProcessList: ['com.tencent.WeWorkMac'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 40,
    isBuiltin: true,
    isEnabled: true,
  },
  {
    id: 'rule-wecom-win',
    name: '企业微信（Windows）',
    platform: 'windows',
    bundleOrProcessList: ['WXWork.exe'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 40,
    isBuiltin: true,
    isEnabled: true,
  },
  {
    id: 'rule-zoom-mac',
    name: 'Zoom（macOS）',
    platform: 'macos',
    bundleOrProcessList: ['us.zoom.xos'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 50,
    isBuiltin: true,
    isEnabled: true,
  },
  {
    id: 'rule-zoom-win',
    name: 'Zoom（Windows）',
    platform: 'windows',
    bundleOrProcessList: ['Zoom.exe', 'CptHost.exe'],
    windowTitleRegex: null,
    requireAudioActivity: true,
    priority: 50,
    isBuiltin: true,
    isEnabled: true,
    notes: 'CptHost.exe 为 Zoom 屏幕共享宿主进程。',
  },
];

export function matchesRuleProcess(
  rule: Pick<DetectionRule, 'platform' | 'bundleOrProcessList'>,
  identifier: string,
  runtimePlatform: 'macos' | 'windows',
): boolean {
  if (rule.platform !== 'both' && rule.platform !== runtimePlatform) {
    return false;
  }
  const normalizedTarget = runtimePlatform === 'windows' ? identifier.toLowerCase() : identifier;
  return rule.bundleOrProcessList.some((entry) => {
    const normalizedEntry = runtimePlatform === 'windows' ? entry.toLowerCase() : entry;
    return normalizedEntry === normalizedTarget;
  });
}
