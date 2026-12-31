import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import type { PermissionKind, PermissionStateValue } from '@shared/types/capture-protocol';
import { DEFAULT_RECORDING_SETTINGS } from '@shared/types/detection';
import { useApp } from '../../context/AppContext';
import { formatShortcutDisplay } from '../../utils/format';
import type { ThemePreference } from '../../utils/theme';
import { Button } from '../../components/ui/Button';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { SelectMenu } from '../../components/ui/SelectMenu';
import { Switch } from '../../components/ui/Switch';

const SHORTCUT_PRESETS = [
  'CommandOrControl+Shift+R',
  'CommandOrControl+Alt+R',
  'CommandOrControl+Shift+K',
  'CommandOrControl+Shift+L',
] as const;

export function GeneralPermissionsTab() {
  const {
    status,
    permissions,
    themePref,
    setThemePref,
    needsPermAttention,
    refreshPermissions,
    setPermissions,
    setPermissionsBusy,
    updateRecordingSettings,
    openStorageDir,
    pushToast,
  } = useApp();

  const [permExpanded, setPermExpanded] = useState(needsPermAttention);
  const [diagOpen, setDiagOpen] = useState(false);
  const [recentLogs, setRecentLogs] = useState<string>('');
  const [logsPath, setLogsPath] = useState<string>('');
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [busyPerm, setBusyPerm] = useState<PermissionKind | null>(null);
  const [refreshingPerms, setRefreshingPerms] = useState(false);

  const settings = status?.settings ?? DEFAULT_RECORDING_SETTINGS;
  const platform = status?.platform ?? 'darwin';
  const allGranted =
    permissions?.microphone === 'granted' &&
    permissions?.systemAudio === 'granted' &&
    permissions?.screenRecording === 'granted';

  const handleRequestPerm = async (kind: PermissionKind) => {
    if (!window.meetmind || busyPerm) return;
    setBusyPerm(kind);
    setPermissionsBusy(true);
    try {
      const res = await window.meetmind.requestPermission(kind);
      setPermissions(res.permissions);
      if (res.message) pushToast(res.message, res.needsRestart ? 'warn' : 'info');
    } catch {
      await window.meetmind.openPermissionSettings(kind).catch(() => undefined);
    } finally {
      setPermissionsBusy(false);
      setBusyPerm(null);
      void refreshPermissions(true);
    }
  };

  const handleOpenPermSettings = async (kind: PermissionKind) => {
    if (!window.meetmind) return;
    await window.meetmind.openPermissionSettings(kind).catch(() => undefined);
  };

  const handleRefreshPerms = async () => {
    setRefreshingPerms(true);
    try {
      await refreshPermissions(true);
    } finally {
      setRefreshingPerms(false);
    }
  };

  const handleOpenLogsDir = async () => {
    if (!window.meetmind?.openLogsDir) return;
    try {
      const res = await window.meetmind.openLogsDir();
      if (!res.opened) pushToast('无法打开日志目录', 'warn');
    } catch {
      pushToast('无法打开日志目录', 'danger');
    }
  };

  const handleLoadRecentLogs = async () => {
    if (!window.meetmind?.readRecentLogs) return;
    setLoadingLogs(true);
    try {
      const res = await window.meetmind.readRecentLogs(120);
      setLogsPath(res.path);
      setRecentLogs(res.content);
    } catch {
      pushToast('读取运行日志失败', 'warn');
    } finally {
      setLoadingLogs(false);
    }
  };

  const handleSelectStorageDir = async () => {
    if (!window.meetmind) return;
    try {
      const selected = await window.meetmind.selectStorageDir();
      if (selected) {
        pushToast('存储目录已更新', 'ok');
      }
    } catch {
      pushToast('更改存储目录失败', 'danger');
    }
  };

  const shortcutOptions = SHORTCUT_PRESETS.map((sc) => ({
    value: sc,
    label: formatShortcutDisplay(sc, platform),
  }));
  const currentShortcut = settings.globalShortcut || DEFAULT_RECORDING_SETTINGS.globalShortcut;
  if (!SHORTCUT_PRESETS.includes(currentShortcut as (typeof SHORTCUT_PRESETS)[number])) {
    shortcutOptions.unshift({
      value: currentShortcut as (typeof SHORTCUT_PRESETS)[number],
      label: formatShortcutDisplay(currentShortcut, platform),
    });
  }

  const permRows: Array<{
    kind: PermissionKind;
    title: string;
    desc: string;
    status: PermissionStateValue | undefined;
    granted: boolean;
  }> = [
    {
      kind: 'microphone',
      title: '麦克风',
      desc: '录制本机发言声道',
      status: permissions?.microphone,
      granted: permissions?.microphone === 'granted',
    },
    {
      kind: 'systemAudio',
      title: '系统音频',
      desc: '录制对方会议声音',
      status: permissions?.systemAudio,
      granted: permissions?.systemAudio === 'granted',
    },
    {
      kind: 'screenRecording',
      title: '屏幕录制',
      desc: '录制共享画面与提取关键帧',
      status: permissions?.screenRecording,
      granted: permissions?.screenRecording === 'granted',
    },
  ];

  return (
    <div className="flat-section">
      <div className="flat-section-title">通用与权限</div>

      <div className="flat-row">
        <div className="flat-row-main">
          <div className="flat-row-title">外观主题</div>
          <div className="flat-row-desc">跟随系统或固定使用浅色 / 深色模式</div>
        </div>
        <SegmentedControl<ThemePreference>
          ariaLabel="外观主题"
          value={themePref}
          onChange={setThemePref}
          options={[
            { value: 'system', label: '跟随系统' },
            { value: 'light', label: '浅色' },
            { value: 'dark', label: '深色' },
          ]}
        />
      </div>

      <div className="flat-row">
        <div className="flat-row-main">
          <div className="flat-row-title">开机自动静默启动（常驻菜单栏）</div>
          <div className="flat-row-desc">
            登录后在菜单栏后台静默待命，不自动弹出主窗口，开会时自动监测并录制
          </div>
        </div>
        <Switch
          checked={Boolean(settings.openAtLogin)}
          ariaLabel="开机自动静默启动（常驻菜单栏）"
          onChange={(checked) =>
            void updateRecordingSettings(
              { openAtLogin: checked },
              checked ? '已开启开机静默启动' : '已关闭开机静默启动',
            )
          }
        />
      </div>

      <div className="flat-row is-col">
        <div className="row-between">
          <div className="flat-row-main">
            <div className="flat-row-title">
              <span>系统权限</span>
              {allGranted && (
                <span className="row-inline small ok-text" style={{ fontWeight: 400 }}>
                  <span className="mm-dot mm-dot-ok" />
                  已全部就绪
                </span>
              )}
              {!allGranted && permissions && (
                <span className="row-inline small" style={{ color: 'var(--warn-text)', fontWeight: 400 }}>
                  <span className="mm-dot mm-dot-warn" />
                  待授权
                </span>
              )}
            </div>
            <div className="flat-row-desc">用于采集麦克风、系统音频与屏幕共享画面</div>
          </div>
          <div className="flat-row-actions">
            <Button
              variant="ghost"
              size="xs"
              disabled={refreshingPerms}
              onClick={() => void handleRefreshPerms()}
            >
              <RefreshCw size={12} className={refreshingPerms ? 'spin' : ''} />
              刷新
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setPermExpanded((v) => !v)}
            >
              {permExpanded ? '收起' : '查看详情'}
            </Button>
          </div>
        </div>

        {(permExpanded || !allGranted) && (
          <div style={{ paddingTop: 4 }}>
            {permRows.map((row) => (
              <div
                key={row.kind}
                style={{
                  padding: '9px 0',
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div className="row-between">
                  <div className="flat-row-main">
                    <span style={{ fontSize: 13, fontWeight: 500 }}>{row.title}</span>
                    <span className="small muted">{row.desc}</span>
                  </div>
                  <div className="btn-row">
                    {row.granted ? (
                      <span className="small ok-text">已授权</span>
                    ) : (
                      <>
                        {row.status === 'denied' && (
                          <span className="small" style={{ color: 'var(--warn-text)' }}>
                            已拒绝
                          </span>
                        )}
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => void handleOpenPermSettings(row.kind)}
                        >
                          系统设置
                        </Button>
                        <Button
                          variant="primary"
                          size="xs"
                          disabled={busyPerm !== null}
                          onClick={() => void handleRequestPerm(row.kind)}
                        >
                          {busyPerm === row.kind
                            ? '处理中…'
                            : row.status === 'denied'
                              ? '重新授权'
                              : '请求授权'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {row.kind === 'screenRecording' && row.status === 'denied' && (
                  <div
                    className="small"
                    style={{
                      color: 'var(--warn-text)',
                      marginTop: 4,
                      lineHeight: 1.45,
                    }}
                  >
                    若系统设置中已勾选（更新或重编后常见），请选中对应应用点「-」移除后重新添加并重启
                    MeetMind。恢复前会议录制会自动降级为仅音频，避免漏录。
                  </div>
                )}
              </div>
            ))}

            <button
              type="button"
              className="dsh-advanced-toggle"
              style={{ marginTop: 6 }}
              onClick={() => setDiagOpen((v) => !v)}
            >
              {diagOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>诊断详情</span>
            </button>

            {diagOpen && (
              <div className="diag-body mono">
                <div>平台：{platform}</div>
                <div>采集助手：{status?.helperRunning ? '运行中' : '未运行'}</div>
                <div>密钥存储：{status?.vaultEncrypted ? '系统钥匙串已加密' : '内存降级模式'}</div>
                <div>麦克风：{permissions?.microphone ?? 'unknown'}</div>
                <div>系统音频：{permissions?.systemAudio ?? 'unknown'}</div>
                <div>屏幕录制：{permissions?.screenRecording ?? 'unknown'}</div>
                {permissions?.tccHostName && (
                  <div>TCC 归属进程：{permissions.tccHostName}</div>
                )}
                <div>
                  宿主 / 助手屏幕权限：{permissions?.hostStatus?.screenRecording ?? 'unknown'} /{' '}
                  {permissions?.helperStatus?.screenRecording ?? 'unknown'}
                </div>
                {permissions?.lastError && <div>权限诊断：{permissions.lastError}</div>}
                {status?.helperError && <div>异常：{status.helperError}</div>}
                {logsPath && <div className="truncate">日志：{logsPath}</div>}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flat-row is-col">
        <div className="row-between">
          <div className="flat-row-main">
            <div className="flat-row-title">诊断与运行日志</div>
            <div className="flat-row-desc">记录后台检测、权限状态与录制异常（自动脱敏密钥）</div>
          </div>
          <div className="flat-row-actions">
            <Button
              variant="ghost"
              size="xs"
              disabled={loadingLogs}
              onClick={() => void handleLoadRecentLogs()}
            >
              {loadingLogs ? '读取中…' : '查看最近日志'}
            </Button>
            <Button variant="secondary" size="xs" onClick={() => void handleOpenLogsDir()}>
              打开日志目录
            </Button>
          </div>
        </div>
        {recentLogs && (
          <pre className="template-preview" style={{ maxHeight: 180, fontSize: 11 }}>
            {recentLogs}
          </pre>
        )}
      </div>

      <div className="flat-row">
        <div className="flat-row-main">
          <div className="flat-row-title">本地存储目录</div>
          <div className="flat-row-desc mono truncate" title={status?.storageRoot || settings.storageRoot}>
            {status?.storageRoot || settings.storageRoot || '默认应用数据目录'}
          </div>
        </div>
        <div className="flat-row-actions">
          <Button variant="secondary" size="xs" onClick={() => void openStorageDir()}>
            打开目录
          </Button>
          <Button variant="secondary" size="xs" onClick={() => void handleSelectStorageDir()}>
            更改目录
          </Button>
        </div>
      </div>

      <div className="flat-row">
        <div className="flat-row-main">
          <div className="flat-row-title">全局录制快捷键</div>
          <div className="flat-row-desc">在任意应用内一键开始或停止手动录制</div>
        </div>
        <SelectMenu
          value={currentShortcut}
          options={shortcutOptions}
          align="right"
          width={184}
          ariaLabel="全局录制快捷键"
          onChange={(val) =>
            void updateRecordingSettings({ globalShortcut: val }, '快捷键已更新')
          }
        />
      </div>
    </div>
  );
}
