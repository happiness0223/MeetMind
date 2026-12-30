import { matchesRuleProcess } from '@shared/presets/detection-rules';
import type { CaptureTarget, LiveSourceItem } from '@shared/types/capture-protocol';
import type { AudioProcessSnapshot, DetectionRule } from '@shared/types/detection';

/**
 * Dedicated meeting apps or isolated meeting sub-bundles that indicate an actual meeting
 * (not merely an IM chat shell). Triggers fast debounce (4s) and clean-exit detection.
 */
const DEDICATED_MEETING_IDENTIFIERS = new Set([
  // Tencent Meeting (P0)
  'com.tencent.meeting',
  'com.tencent.wemeet',
  'com.tencent.voov',
  'wemeetapp.exe',
  // DingTalk dedicated meeting sub-bundle (P1; meetingbuddy is a background assistant, not an active meeting)
  '5zsl2cju2t.com.dingtalk.meeting',
  'dingmeeting.exe',
  // Zoom
  'us.zoom.xos',
  'zoom.exe',
  'cpthost.exe',
  // Webex
  'com.cisco.webexmeetingsapp',
  'ciscocollabhost.exe',
]);

/**
 * Multi-purpose IM chat shells and browsers where audio output alone (voice messages, videos,
 * chimes, warm Chromium output streams) OR mic-only voice input (voice-to-text, voice notes)
 * must NEVER trigger automatic meeting recording.
 */
const IM_SHELL_IDENTIFIERS = new Set([
  'com.alibaba.dingtalkmac',
  'dingtalk.exe',
  '5zsl2cju2t.com.dingtalk.meetingbuddy',
  'com.electron.lark',
  'com.electron.lark.helper',
  'com.bytedance.feishu',
  'feishu.exe',
  'lark.exe',
  'com.tencent.weworkmac',
  'wxwork.exe',
  'com.tencent.xinwechat',
  'wechat.exe',
  'weixin.exe',
  'com.tencent.qq',
  'qq.exe',
  'com.tinyspeck.slackmacgap',
  'slack.exe',
  'com.hnc.discord',
  'discord.exe',
  'com.microsoft.teams',
  'com.microsoft.teams2',
  'ms-teams.exe',
  'teams.exe',
  'com.google.chrome',
  'com.google.chrome.helper',
  'com.apple.safari',
  'com.microsoft.edgemac',
  'company.thebrowser.browser',
  'org.mozilla.firefox',
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
]);

export interface MatchedRuleSource {
  rule: DetectionRule;
  snapshot: AudioProcessSnapshot;
  target: CaptureTarget;
}

export interface SourceMatchResult {
  matches: MatchedRuleSource[];
  snapshots: AudioProcessSnapshot[];
  targetsByRuleId: Map<string, CaptureTarget>;
}

interface PreviousRuleTracking {
  primaryPid: number;
  allPids: Set<number>;
  dedicatedPids: Set<number>;
  appName: string;
  matchedBundleOrProcess: string;
  hasDedicatedMeetingProcess: boolean;
  requireAudioActivity: boolean;
}

function isDedicatedMeetingSource(source: LiveSourceItem): boolean {
  const bundleLower = source.bundleId?.toLowerCase();
  if (bundleLower && DEDICATED_MEETING_IDENTIFIERS.has(bundleLower)) {
    return true;
  }
  const procLower = source.processName.toLowerCase();
  return DEDICATED_MEETING_IDENTIFIERS.has(procLower);
}

function isImShellSource(source: LiveSourceItem): boolean {
  const bundleLower = source.bundleId?.toLowerCase();
  if (bundleLower && IM_SHELL_IDENTIFIERS.has(bundleLower)) {
    return true;
  }
  const procLower = source.processName.toLowerCase();
  return IM_SHELL_IDENTIFIERS.has(procLower);
}

function isDescendantOfAny(
  source: LiveSourceItem,
  ancestorPids: Set<number>,
  byPid: Map<number, LiveSourceItem>,
): boolean {
  let cursorPpid = source.ppid;
  let depth = 0;
  const visited = new Set<number>([source.pid]);
  while (
    cursorPpid !== undefined &&
    cursorPpid > 1 &&
    depth < 10 &&
    !visited.has(cursorPpid)
  ) {
    if (ancestorPids.has(cursorPpid)) {
      return true;
    }
    visited.add(cursorPpid);
    cursorPpid = byPid.get(cursorPpid)?.ppid;
    depth += 1;
  }
  return false;
}

function sourceMatchesRuleDirectly(
  rule: DetectionRule,
  source: LiveSourceItem,
  runtimePlatform: 'macos' | 'windows',
): string | null {
  if (source.bundleId && matchesRuleProcess(rule, source.bundleId, runtimePlatform)) {
    return source.bundleId;
  }
  if (source.processName && matchesRuleProcess(rule, source.processName, runtimePlatform)) {
    return source.processName;
  }
  return null;
}

function computeSourceArea(source: LiveSourceItem): number {
  if (typeof source.largestWindowArea === 'number' && Number.isFinite(source.largestWindowArea)) {
    return Math.max(0, source.largestWindowArea);
  }
  const w = source.width ?? 0;
  const h = source.height ?? 0;
  return Math.max(0, w * h);
}

function computeSourceVisibleMainWindowCount(source: LiveSourceItem): number {
  if (typeof source.visibleMainWindowCount === 'number' && Number.isFinite(source.visibleMainWindowCount)) {
    return Math.max(0, source.visibleMainWindowCount);
  }
  return (source.width ?? 0) >= 200 && (source.height ?? 0) >= 120 ? 1 : 0;
}

function hasFullSizedWindow(source: LiveSourceItem): boolean {
  const w = source.width ?? 0;
  const h = source.height ?? 0;
  if (w >= 400 && h >= 200) return true;
  return computeSourceArea(source) >= 400 * 200;
}

function isSourceCollapsedToolbar(source: LiveSourceItem): boolean {
  if (source.isCollapsedToolbar === true) return true;
  if (source.isCollapsedToolbar === false) return false;
  const w = source.width ?? 0;
  const h = source.height ?? 0;
  return w > 0 && h > 0 && (w < 400 || h < 200);
}

const MAX_TITLE_MATCH_CHARS = 512;

/**
 * Conservative static check rejecting common catastrophic-backtracking (ReDoS) regex shapes:
 * - nested quantifiers such as `(a+)+`, `(.*)*`, `([^/]+)+`, `(a|b+)+`
 * - quantified alternation groups whose branches can overlap on short inputs
 */
function hasNestedQuantifierRisk(pattern: string): boolean {
  let escaped = false;
  let inCharClass = false;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|') {
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      if (!closed) continue;
      const next = pattern[i + 1];
      const isQuantified = next === '+' || next === '*' || next === '{';
      if (isQuantified && (closed.hasQuantifier || closed.hasAlternation)) {
        return true;
      }
      const parent = groupStack[groupStack.length - 1];
      if (parent && (closed.hasQuantifier || isQuantified)) {
        parent.hasQuantifier = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasQuantifier = true;
      // Reject directly stacked quantifiers like `a++` or `.*+` or `a**`
      const prev = pattern[i - 1];
      if (prev === '+' || prev === '*' || prev === '}') {
        return true;
      }
    }
  }
  return false;
}

function compileSafeRegex(pattern: string | null): RegExp | null {
  if (!pattern || !pattern.trim() || pattern.length > 256) return null;
  if (hasNestedQuantifierRisk(pattern)) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

/**
 * Stateful source matcher that maps raw `LiveSourceItem[]` from `MeetMindHelper`
 * + enabled `DetectionRule[]` into `AudioProcessSnapshot[]` and `CaptureTarget`s.
 *
 * Supports:
 * - Multi-process tree aggregation via `ppid` ancestry (Tencent Meeting P0, DingTalk P1, Feishu, etc.)
 * - Dedicated meeting subprocess distinction (e.g. `5ZSL2CJU2T.com.dingtalk.meeting` vs `com.alibaba.DingTalkMac`)
 * - Collapsed screen-share toolbar detection even when an IM main window stays open
 * - Previous active PID tracking so `processExitedCleanly` is accurately set when a meeting process exits
 */
export class SourceMatcher {
  private readonly previousByRule = new Map<string, PreviousRuleTracking>();

  reset(): void {
    this.previousByRule.clear();
  }

  match(
    sources: LiveSourceItem[],
    rules: DetectionRule[],
    runtimePlatform: 'macos' | 'windows' = process.platform === 'win32' ? 'windows' : 'macos',
  ): SourceMatchResult {
    const enabledRules = [...rules]
      .filter((r) => r.isEnabled && (r.platform === 'both' || r.platform === runtimePlatform))
      .sort((a, b) => a.priority - b.priority);

    const byPid = new Map<number, LiveSourceItem>();
    for (const src of sources) {
      byPid.set(src.pid, src);
    }

    const matches: MatchedRuleSource[] = [];
    const snapshots: AudioProcessSnapshot[] = [];
    const targetsByRuleId = new Map<string, CaptureTarget>();
    const nextTracking = new Map<string, PreviousRuleTracking>();

    for (const rule of enabledRules) {
      const directMatchedPids = new Set<number>();
      const matchedIdByPid = new Map<number, string>();

      for (const src of sources) {
        const directId = sourceMatchesRuleDirectly(rule, src, runtimePlatform);
        if (directId) {
          directMatchedPids.add(src.pid);
          matchedIdByPid.set(src.pid, directId);
        }
      }

      if (directMatchedPids.size === 0) {
        continue;
      }

      // Include descendant helper processes via ppid ancestry chain (cycle-safe).
      const group: LiveSourceItem[] = [];
      const groupPids = new Set<number>();
      for (const src of sources) {
        if (directMatchedPids.has(src.pid)) {
          group.push(src);
          groupPids.add(src.pid);
          continue;
        }
        let cursorPpid = src.ppid;
        let depth = 0;
        const visited = new Set<number>([src.pid]);
        while (
          cursorPpid !== undefined &&
          cursorPpid > 1 &&
          depth < 10 &&
          !visited.has(cursorPpid)
        ) {
          if (directMatchedPids.has(cursorPpid)) {
            group.push(src);
            groupPids.add(src.pid);
            break;
          }
          visited.add(cursorPpid);
          const parent = byPid.get(cursorPpid);
          cursorPpid = parent?.ppid;
          depth += 1;
        }
      }

      // Optional window title regex filter (only matches if a non-empty title satisfies regex).
      const titleRegex = compileSafeRegex(rule.windowTitleRegex);
      if (rule.windowTitleRegex && rule.windowTitleRegex.trim().length > 0) {
        if (!titleRegex) continue;
        const anyTitleMatches = group.some((s) =>
          Boolean(s.title && titleRegex.test(s.title.slice(0, MAX_TITLE_MATCH_CHARS))),
        );
        if (!anyTitleMatches) continue;
      }

      const dedicatedSources = group.filter(isDedicatedMeetingSource);
      const hasDedicatedMeetingProcess = dedicatedSources.length > 0;
      const dedicatedPidSet = new Set(dedicatedSources.map((s) => s.pid));
      const dedicatedAudioScope = hasDedicatedMeetingProcess
        ? group.filter(
            (s) => dedicatedPidSet.has(s.pid) || isDescendantOfAny(s, dedicatedPidSet, byPid),
          )
        : group;

      // Pick primary source: prefer dedicated meeting process with largest window / audio IO.
      const sortedForPrimary = [...group].sort((a, b) => {
        const score = (s: LiveSourceItem): number =>
          (isDedicatedMeetingSource(s) ? 1_000_000_000 : 0) +
          (s.isRunningInput ? 100_000_000 : 0) +
          (s.isRunningOutput ? 50_000_000 : 0) +
          (s.windowId ? 10_000_000 : 0) +
          computeSourceArea(s);
        return score(b) - score(a);
      });
      const primary = sortedForPrimary[0];

      // Strictly scope audio IO to dedicated meeting process & descendants when present
      // so sibling IM chat activity (e.g. DingTalkMac message chime) never triggers meeting detection.
      const isRunningInput = dedicatedAudioScope.some((s) => Boolean(s.isRunningInput));
      const isRunningOutput = dedicatedAudioScope.some((s) => Boolean(s.isRunningOutput));
      const isImShellOnly = !hasDedicatedMeetingProcess && group.some(isImShellSource);

      // For window geometry & collapsed toolbar detection, prefer dedicated meeting sources
      // when present (so DingMeeting collapsing into a toolbar isn't masked by DingTalkMac chat window).
      const windowScope = hasDedicatedMeetingProcess ? dedicatedSources : group;
      const visibleMainWindowCount = windowScope.reduce(
        (sum, s) => sum + computeSourceVisibleMainWindowCount(s),
        0,
      );
      const largestWindowArea = windowScope.reduce(
        (max, s) => Math.max(max, computeSourceArea(s)),
        0,
      );
      const explicitShareOrCollapsed = windowScope.some((s) => s.isCollapsedToolbar === true);
      const anyFullWindow = windowScope.some(hasFullSizedWindow);
      const isCollapsedToolbar =
        explicitShareOrCollapsed || (!anyFullWindow && windowScope.some(isSourceCollapsedToolbar));

      const matchedBundleOrProcess =
        matchedIdByPid.get(primary.pid) ??
        primary.bundleId ??
        primary.processName;

      // Determine whether a previously tracked dedicated meeting subprocess (e.g. DingMeeting)
      // exited cleanly while an IM shell (e.g. DingTalkMac) remains open with closed audio IO.
      const prev = this.previousByRule.get(rule.id);
      let processExitedCleanly = false;
      if (prev && !isRunningInput && !isRunningOutput) {
        if (prev.dedicatedPids.size > 0) {
          const anyPrevDedicatedAlive = [...prev.dedicatedPids].some((pid) => byPid.has(pid));
          if (!anyPrevDedicatedAlive) {
            processExitedCleanly = true;
          }
        } else if (!byPid.has(prev.primaryPid)) {
          processExitedCleanly = true;
        }
      }

      const matchedTitle =
        windowScope.find((s) => s.title && s.title.trim().length > 0)?.title ??
        group.find((s) => s.title && s.title.trim().length > 0)?.title ??
        null;

      const ruleExpectsDedicatedMeetingProcess = rule.bundleOrProcessList.some((entry) =>
        DEDICATED_MEETING_IDENTIFIERS.has(entry.toLowerCase()),
      );

      const snapshot: AudioProcessSnapshot = {
        ruleId: rule.id,
        appName: rule.name,
        pid: primary.pid,
        matchedBundleOrProcess,
        isRunningInput,
        isRunningOutput,
        hasDedicatedMeetingProcess,
        isImShellOnly,
        ruleExpectsDedicatedMeetingProcess,
        visibleMainWindowCount,
        largestWindowArea,
        isCollapsedToolbar,
        windowTitle: matchedTitle,
        processExitedCleanly,
        requireAudioActivity: rule.requireAudioActivity,
      };

      // Build ordered CaptureTarget (dedicated meeting PIDs first, then rest of process tree).
      const orderedPids = [
        ...dedicatedSources.map((s) => s.pid),
        ...group.filter((s) => !isDedicatedMeetingSource(s)).map((s) => s.pid),
      ];
      const uniquePids = Array.from(new Set(orderedPids));

      const uniqueBundleIds = Array.from(
        new Set(
          group
            .map((s) => s.bundleId)
            .filter((b): b is string => Boolean(b && b.trim().length > 0)),
        ),
      );
      const preferredWindowId =
        windowScope.find((s) => typeof s.windowId === 'number' && s.windowId > 0)?.windowId ??
        primary.windowId ??
        null;

      const target: CaptureTarget = {
        pids: uniquePids,
        bundleIds: uniqueBundleIds,
        windowId: preferredWindowId,
        fallbackDisplay: true,
      };

      matches.push({ rule, snapshot, target });
      snapshots.push(snapshot);
      targetsByRuleId.set(rule.id, target);

      nextTracking.set(rule.id, {
        primaryPid: primary.pid,
        allPids: groupPids,
        dedicatedPids: new Set(dedicatedSources.map((s) => s.pid)),
        appName: rule.name,
        matchedBundleOrProcess,
        hasDedicatedMeetingProcess,
        requireAudioActivity: rule.requireAudioActivity,
      });
    }

    // For rules whose processes completely vanished since the previous tick,
    // emit a one-tick `processExitedCleanly: true` snapshot so the state machine
    // shortens GRACE_WAIT immediately to 4s.
    for (const [prevRuleId, prev] of this.previousByRule.entries()) {
      if (nextTracking.has(prevRuleId)) continue;
      const anyStillAlive = [...prev.allPids].some((pid) => byPid.has(pid));
      if (!anyStillAlive) {
        snapshots.push({
          ruleId: prevRuleId,
          appName: prev.appName,
          pid: prev.primaryPid,
          matchedBundleOrProcess: prev.matchedBundleOrProcess,
          isRunningInput: false,
          isRunningOutput: false,
          hasDedicatedMeetingProcess: prev.hasDedicatedMeetingProcess,
          visibleMainWindowCount: 0,
          largestWindowArea: 0,
          isCollapsedToolbar: false,
          windowTitle: null,
          processExitedCleanly: true,
          requireAudioActivity: prev.requireAudioActivity,
        });
      }
    }

    this.previousByRule.clear();
    for (const [ruleId, tracking] of nextTracking.entries()) {
      this.previousByRule.set(ruleId, tracking);
    }

    return { matches, snapshots, targetsByRuleId };
  }
}

/**
 * Convenience stateless helper wrapping `SourceMatcher` for single-shot matching.
 */
export function matchSourcesToSnapshots(
  sources: LiveSourceItem[],
  rules: DetectionRule[],
  runtimePlatform: 'macos' | 'windows' = process.platform === 'win32' ? 'windows' : 'macos',
): SourceMatchResult {
  const matcher = new SourceMatcher();
  return matcher.match(sources, rules, runtimePlatform);
}
