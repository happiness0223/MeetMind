import { Check, Eye, EyeOff, Loader2, PanelLeft, PlusCircle, Upload } from 'lucide-react';
import { useState } from 'react';
import type { PermissionKind } from '@shared/types/capture-protocol';
import type { SettingsSection } from '@shared/types/ipc';
import { LLM_PROVIDER_PRESETS } from '@shared/presets/llm-providers';
import { useApp } from '../../context/AppContext';
import { useSettings } from '../../context/SettingsContext';
import { Button } from '../ui/Button';
import { SelectMenu } from '../ui/SelectMenu';
import { Switch } from '../ui/Switch';

const QUICK_PRESET_KEYS = ['siliconflow', 'deepseek', 'bigmodel', 'openai', 'gemini'] as const;

interface OnboardingViewProps {
  onConfigured: () => void;
  onOpenImport?: () => void;
  onOpenSettings: (section: SettingsSection) => void;
}

export function OnboardingView({
  onConfigured,
  onOpenImport,
  onOpenSettings,
}: OnboardingViewProps) {
  const {
    status,
    permissions,
    sidebarCollapsed,
    toggleSidebar,
    needsPermAttention,
    needsAiAttention,
    refreshPermissions,
    setPermissions,
    setPermissionsBusy,
    updateRecordingSettings,
    startRecording,
    pushToast,
  } = useApp();
  const { refreshAiAndAsr } = useSettings();

  const [presetKey, setPresetKey] = useState<string>('siliconflow');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyPerm, setBusyPerm] = useState<PermissionKind | null>(null);

  const presetOptions = QUICK_PRESET_KEYS.map((key) => {
    const p = LLM_PROVIDER_PRESETS.find((item) => item.presetKey === key);
    return {
      value: key,
      label: p?.name ?? key,
      sublabel: key === 'siliconflow' ? '支持 1 Key 自动打通转写与纪要' : undefined,
    };
  });

  const handleGrantPermission = async (kind: PermissionKind) => {
    if (!window.meetmind || busyPerm) return;
    setBusyPerm(kind);
    setPermissionsBusy(true);
    try {
      const res = await window.meetmind.requestPermission(kind);
      setPermissions(res.permissions);
      if (res.message) pushToast(res.message, 'info');
    } catch {
      await window.meetmind.openPermissionSettings(kind).catch(() => undefined);
    } finally {
      setPermissionsBusy(false);
      setBusyPerm(null);
      void refreshPermissions(true);
    }
  };

  const handleSaveQuickKey = async () => {
    const trimmed = apiKey.trim();
    if (!trimmed || !window.meetmind || saving) return;
    const preset = LLM_PROVIDER_PRESETS.find((p) => p.presetKey === presetKey);
    if (!preset) return;
    setSaving(true);
    try {
      const defaultModel = preset.suggestedModels[0]?.modelId || null;
      await window.meetmind.upsertLlmProvider({
        id: preset.presetKey,
        name: preset.name,
        presetKey: preset.presetKey,
        protocol: preset.protocol,
        baseUrl: preset.baseUrl,
        defaultModel,
        isLocal: false,
        apiKey: trimmed,
        apiKeyRequired: true,
        ttfbTimeoutMs: preset.defaultTtfbTimeoutMs,
        isEnabled: true,
      });
      await refreshAiAndAsr();
      setApiKey('');
      pushToast('模型 API 已保存并启用', 'ok');
      onConfigured();
    } catch (err) {
      pushToast(err instanceof Error ? `保存失败：${err.message}` : '保存失败', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const showSetup = needsPermAttention || needsAiAttention;
  const isMac = status?.platform !== 'win32' && status?.platform !== 'linux';
  const permItems: Array<{ kind: PermissionKind; label: string; granted: boolean }> = [
    { kind: 'microphone', label: '麦克风', granted: permissions?.microphone === 'granted' },
    { kind: 'systemAudio', label: '系统音频', granted: permissions?.systemAudio === 'granted' },
    {
      kind: 'screenRecording',
      label: '屏幕录制',
      granted: permissions?.screenRecording === 'granted',
    },
  ];

  return (
    <div className="empty-workspace">
      <div
        className={`empty-drag-bar drag-region ${
          sidebarCollapsed && isMac ? 'has-traffic-clearance' : ''
        }`}
      >
        {sidebarCollapsed && (
          <button
            type="button"
            className="sidebar-icon-btn no-drag"
            title="展开侧栏 (Cmd+E)"
            aria-label="展开侧栏"
            onClick={toggleSidebar}
          >
            <PanelLeft size={16} strokeWidth={1.7} />
          </button>
        )}
      </div>

      <div className="onboarding-center">
        {!showSetup ? (
          <div className="mm-empty">
            <div className="mm-empty-title">暂无选中的会议</div>
            <div className="mm-empty-desc">
              从左侧选择一场会议查看纪要与逐字稿，立即开始录制，或导入本地视频/录音进行分析。
            </div>
            <div className="btn-row" style={{ marginTop: 6 }}>
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  void startRecording(status?.settings?.defaultCaptureMode ?? 'video_audio')
                }
              >
                <PlusCircle size={14} />
                开始录制
              </Button>
              {onOpenImport && (
                <Button variant="secondary" size="sm" onClick={onOpenImport}>
                  <Upload size={14} />
                  导入音视频
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="onboarding-inner">
            <h1 className="onboarding-title">准备就绪</h1>
            <p className="onboarding-subtitle">完成以下两步后，开会时将自动静默录制并生成纪要。</p>

            <div className="onboarding-step">
              <div className="onboarding-step-head">
                <span className="onboarding-step-title">
                  <span className={`onboarding-step-num ${!needsPermAttention ? 'is-done' : ''}`}>
                    {!needsPermAttention ? <Check size={12} /> : '1'}
                  </span>
                  <span>系统权限与自动录制</span>
                </span>
                <label className="row-inline small muted" style={{ cursor: 'pointer' }}>
                  <span>开会时自动录制</span>
                  <Switch
                    size="sm"
                    checked={status?.settings?.autoDetectEnabled ?? true}
                    ariaLabel="开会时自动录制"
                    onChange={(checked) =>
                      void updateRecordingSettings({ autoDetectEnabled: checked })
                    }
                  />
                </label>
              </div>

              {needsPermAttention ? (
                <div className="onboarding-perm-list">
                  {permItems.map((item) => (
                    <div key={item.kind} className="onboarding-perm-row">
                      <span>{item.label}</span>
                      {item.granted ? (
                        <span className="ok-text small">已授权</span>
                      ) : (
                        <Button
                          variant="secondary"
                          size="xs"
                          disabled={busyPerm !== null}
                          onClick={() => void handleGrantPermission(item.kind)}
                        >
                          {busyPerm === item.kind ? '处理中…' : '授权'}
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="onboarding-perm-list small ok-text">系统权限已全部就绪</div>
              )}
            </div>

            <div className="onboarding-step">
              <div className="onboarding-step-head">
                <span className="onboarding-step-title">
                  <span className={`onboarding-step-num ${!needsAiAttention ? 'is-done' : ''}`}>
                    {!needsAiAttention ? <Check size={12} /> : '2'}
                  </span>
                  <span>模型 API</span>
                </span>
                <button
                  type="button"
                  className="mm-btn-link"
                  onClick={() => onOpenSettings('models')}
                >
                  打开完整模型设置
                </button>
              </div>

              {needsAiAttention ? (
                status?.readiness?.llmReady && !status?.readiness?.asrReady ? (
                  <div className="onboarding-key-area">
                    <div className="small ok-text">纪要模型已就绪</div>
                    <div className="small muted">
                      当前模型仅用于生成纪要，请在「设置 → 模型 → 辅助模型」补充语音转写 (ASR) 接口（如硅基流动、Groq 或 OpenAI）。
                    </div>
                    <div>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => onOpenSettings('models')}
                      >
                        配置语音转写
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="onboarding-key-area">
                    <SelectMenu
                      value={presetKey}
                      options={presetOptions}
                      onChange={setPresetKey}
                      fullWidth
                      ariaLabel="选择模型提供商"
                    />
                    <div className="mm-input-group">
                      <input
                        type={showKey ? 'text' : 'password'}
                        className="mm-input"
                        placeholder="粘贴 API 密钥"
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSaveQuickKey();
                        }}
                      />
                      <Button
                        variant="secondary"
                        iconOnly
                        aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                        onClick={() => setShowKey((v) => !v)}
                      >
                        {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                      </Button>
                    </div>
                    <div className="row-between">
                      <span className="small muted">密钥仅加密保存于系统钥匙串。</span>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!apiKey.trim() || saving}
                        onClick={() => void handleSaveQuickKey()}
                      >
                        {saving && <Loader2 size={13} className="spin" />}
                        保存并启用
                      </Button>
                    </div>
                  </div>
                )
              ) : (
                <div className="onboarding-key-area small ok-text">模型与转写服务已就绪</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
