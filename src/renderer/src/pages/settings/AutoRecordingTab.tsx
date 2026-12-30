import { ChevronDown, ChevronRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { LiveSourceItem } from '@shared/types/capture-protocol';
import { DEFAULT_RECORDING_SETTINGS, type DetectionPlatform } from '@shared/types/detection';
import type { CaptureMode } from '@shared/types/meeting';
import { useApp } from '../../context/AppContext';
import { useSettings } from '../../context/SettingsContext';
import { Button } from '../../components/ui/Button';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { SelectMenu, type SelectMenuOption } from '../../components/ui/SelectMenu';
import { Switch } from '../../components/ui/Switch';

const RETENTION_OPTIONS: ReadonlyArray<SelectMenuOption> = [
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: '0', label: '永久保留' },
];

const MIN_DURATION_OPTIONS: ReadonlyArray<SelectMenuOption> = [
  { value: '15000', label: '15 秒' },
  { value: '30000', label: '30 秒' },
  { value: '60000', label: '60 秒' },
];

const PLATFORM_OPTIONS: ReadonlyArray<SelectMenuOption<DetectionPlatform>> = [
  { value: 'macos', label: 'macOS' },
  { value: 'windows', label: 'Windows' },
  { value: 'both', label: '双平台' },
];

export function AutoRecordingTab() {
  const { status, updateRecordingSettings, pushToast } = useApp();
  const { asrSettings, detectionRules, refreshDetection, updateAsrSettings } = useSettings();

  const [advOpen, setAdvOpen] = useState(false);
  const [liveSources, setLiveSources] = useState<LiveSourceItem[]>([]);
  const [loadingLive, setLoadingLive] = useState(false);
  const [newRuleName, setNewRuleName] = useState('');
  const [newRuleBundles, setNewRuleBundles] = useState('');
  const [newRulePlatform, setNewRulePlatform] = useState<DetectionPlatform>('macos');
  const [savingRule, setSavingRule] = useState(false);

  const settings = status?.settings ?? DEFAULT_RECORDING_SETTINGS;
  const builtinRules = detectionRules.filter((r) => r.isBuiltin);
  const customRules = detectionRules.filter((r) => !r.isBuiltin);

  const handleToggleRule = async (ruleId: string, enabled: boolean) => {
    if (!window.meetmind) return;
    try {
      await window.meetmind.toggleDetectionRule(ruleId, enabled);
      await refreshDetection();
    } catch {
      pushToast('更新规则失败', 'danger');
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!window.meetmind) return;
    try {
      await window.meetmind.deleteDetectionRule(ruleId);
      await refreshDetection();
      pushToast('已删除自定义规则', 'ok');
    } catch {
      pushToast('删除规则失败', 'danger');
    }
  };

  const handleAddRule = async () => {
    if (!window.meetmind || !newRuleName.trim() || !newRuleBundles.trim()) {
      pushToast('请填写应用名称与 Bundle ID / 进程名', 'warn');
      return;
    }
    const list = newRuleBundles
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) return;

    setSavingRule(true);
    try {
      await window.meetmind.upsertDetectionRule({
        name: newRuleName.trim(),
        platform: newRulePlatform,
        bundleOrProcessList: list,
        windowTitleRegex: null,
        requireAudioActivity: true,
        priority: 100,
        isEnabled: true,
      });
      setNewRuleName('');
      setNewRuleBundles('');
      await refreshDetection();
      pushToast('已添加检测规则', 'ok');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '添加规则失败', 'danger');
    } finally {
      setSavingRule(false);
    }
  };

  const handleRefreshLive = async () => {
    if (!window.meetmind) return;
    setLoadingLive(true);
    try {
      const list = await window.meetmind.listLiveSources();
      setLiveSources(list);
    } catch {
      pushToast('探测实时进程失败', 'warn');
    } finally {
      setLoadingLive(false);
    }
  };

  return (
    <div>
      <div className="flat-section">
        <div className="flat-section-title">自动录制</div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">开会时自动录制</div>
            <div className="flat-row-desc">
              后台低开销监测会议软件音频活动，无需手动点开始（与侧栏底部开关同步）
            </div>
          </div>
          <Switch
            checked={Boolean(settings.autoDetectEnabled)}
            ariaLabel="开会时自动录制"
            onChange={(checked) =>
              void updateRecordingSettings(
                { autoDetectEnabled: checked },
                checked ? '已开启自动录制' : '已暂停自动录制',
              )
            }
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">默认录制模式</div>
            <div className="flat-row-desc">
              音视频模式会在录后自动识别共享画面；若整场未检测到共享画面，将自动转为纯录音并释放视频空间
            </div>
          </div>
          <SegmentedControl<CaptureMode>
            ariaLabel="默认录制模式"
            value={settings.defaultCaptureMode}
            onChange={(val) =>
              void updateRecordingSettings({ defaultCaptureMode: val }, '默认录制模式已更新')
            }
            options={[
              { value: 'video_audio', label: '音视频' },
              { value: 'audio_only', label: '仅录音' },
            ]}
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">录后自动转写</div>
            <div className="flat-row-desc">会议结束保存后自动生成双轨逐字稿</div>
          </div>
          <Switch
            checked={asrSettings.autoProcessAfterRecording}
            ariaLabel="录后自动转写"
            onChange={(checked) =>
              void updateAsrSettings({ autoProcessAfterRecording: checked })
            }
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">转写后自动生成纪要</div>
            <div className="flat-row-desc">逐字稿就绪后自动调用默认模型与模板生成纪要</div>
          </div>
          <Switch
            checked={asrSettings.autoSummarizeAfterAsr}
            ariaLabel="转写后自动生成纪要"
            onChange={(checked) => void updateAsrSettings({ autoSummarizeAfterAsr: checked })}
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">双轨回声过滤</div>
            <div className="flat-row-desc">外放开会时自动剔除被麦克风二次收录的对方声音</div>
          </div>
          <Switch
            checked={asrSettings.echoSuppressionPolicy !== 'always_off'}
            ariaLabel="双轨回声过滤"
            onChange={(checked) =>
              void updateAsrSettings({
                echoSuppressionPolicy: checked ? 'auto' : 'always_off',
              })
            }
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">异常中断自动恢复</div>
            <div className="flat-row-desc">应用意外重启后自动继续整理已保存的音频轨道</div>
          </div>
          <Switch
            checked={asrSettings.autoProcessRecovered}
            ariaLabel="异常中断自动恢复"
            onChange={(checked) => void updateAsrSettings({ autoProcessRecovered: checked })}
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">视频保留期限</div>
            <div className="flat-row-desc">过期后自动清理原视频文件，保留音频、关键帧与纪要</div>
          </div>
          <SelectMenu
            value={String(settings.videoRetentionDays)}
            options={RETENTION_OPTIONS}
            align="right"
            width={132}
            ariaLabel="视频保留期限"
            onChange={(val) =>
              void updateRecordingSettings(
                { videoRetentionDays: Number(val) },
                '视频保留期限已更新',
              )
            }
          />
        </div>

        <div className="flat-row">
          <div className="flat-row-main">
            <div className="flat-row-title">最短有效时长</div>
            <div className="flat-row-desc">短于此时长的误触录制将自动丢弃</div>
          </div>
          <SelectMenu
            value={String(settings.minDurationMs)}
            options={MIN_DURATION_OPTIONS}
            align="right"
            width={132}
            ariaLabel="最短有效时长"
            onChange={(val) =>
              void updateRecordingSettings({ minDurationMs: Number(val) }, '最短时长已更新')
            }
          />
        </div>
      </div>

      <div className="flat-section">
        <div className="flat-section-title">内置会议应用</div>

        {builtinRules.map((rule) => (
          <div key={rule.id} className="flat-row">
            <div className="flat-row-main">
              <div className="flat-row-title">{rule.name}</div>
              <div className="flat-row-desc mono small truncate">
                {rule.bundleOrProcessList.join(' · ')}
              </div>
            </div>
            <Switch
              size="sm"
              checked={rule.isEnabled}
              ariaLabel={`监测 ${rule.name}`}
              onChange={(checked) => void handleToggleRule(rule.id, checked)}
            />
          </div>
        ))}

        <div style={{ paddingTop: 14 }}>
          <button
            type="button"
            className="dsh-advanced-toggle"
            onClick={() => setAdvOpen((v) => !v)}
          >
            {advOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>高级规则与实时进程探测</span>
          </button>

          {advOpen && (
            <div className="dsh-advanced-body" style={{ marginTop: 10 }}>
              {customRules.length > 0 && (
                <div>
                  {customRules.map((rule) => (
                    <div key={rule.id} className="flat-row">
                      <div className="flat-row-main">
                        <div className="flat-row-title">{rule.name}</div>
                        <div className="flat-row-desc mono small">
                          {rule.platform} · {rule.bundleOrProcessList.join(', ')}
                        </div>
                      </div>
                      <div className="flat-row-actions">
                        <Switch
                          size="sm"
                          checked={rule.isEnabled}
                          onChange={(checked) => void handleToggleRule(rule.id, checked)}
                        />
                        <button
                          type="button"
                          className="sidebar-icon-btn"
                          aria-label="删除规则"
                          onClick={() => void handleDeleteRule(rule.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="dsh-add-card" style={{ marginTop: 4 }}>
                <div className="dsh-grid-2">
                  <div className="mm-field">
                    <label className="mm-field-label">规则名称</label>
                    <input
                      type="text"
                      className="mm-input mm-input-sm"
                      placeholder="例如 Webex"
                      value={newRuleName}
                      onChange={(e) => setNewRuleName(e.target.value)}
                    />
                  </div>
                  <div className="mm-field">
                    <label className="mm-field-label">平台</label>
                    <SelectMenu
                      value={newRulePlatform}
                      options={PLATFORM_OPTIONS}
                      fullWidth
                      size="sm"
                      ariaLabel="检测规则平台"
                      onChange={setNewRulePlatform}
                    />
                  </div>
                </div>
                <div className="mm-field">
                  <label className="mm-field-label">Bundle ID 或进程名（逗号分隔）</label>
                  <input
                    type="text"
                    className="mm-input mm-input-sm"
                    placeholder="com.cisco.webexmeetingsapp"
                    value={newRuleBundles}
                    onChange={(e) => setNewRuleBundles(e.target.value)}
                  />
                </div>
                <div className="dsh-card-footer">
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={savingRule}
                    onClick={() => void handleAddRule()}
                  >
                    <Plus size={12} />
                    添加规则
                  </Button>
                </div>
              </div>

              <div className="row-between" style={{ paddingTop: 6 }}>
                <span className="small muted">实时进程与音频 IO 探测</span>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={loadingLive}
                  onClick={() => void handleRefreshLive()}
                >
                  <RefreshCw size={11} className={loadingLive ? 'spin' : ''} />
                  探测
                </Button>
              </div>

              {liveSources.length > 0 && (
                <div className="mm-table-wrap">
                  <table className="mm-table">
                    <thead>
                      <tr>
                        <th>进程 / Bundle ID</th>
                        <th>PID</th>
                        <th>音频活动</th>
                      </tr>
                    </thead>
                    <tbody>
                      {liveSources.map((src, idx) => (
                        <tr key={`${src.pid}-${src.windowId ?? idx}`}>
                          <td className="mono small">
                            {src.bundleId || src.processName}
                          </td>
                          <td className="mono small">{src.pid}</td>
                          <td className="small muted">
                            {src.isRunningInput && src.isRunningOutput
                              ? '麦 + 输出'
                              : src.isRunningInput
                                ? '仅麦克风'
                                : src.isRunningOutput
                                  ? '仅输出'
                                  : '静默'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
