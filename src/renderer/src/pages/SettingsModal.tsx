import { Cpu, FileText, Radio, Sliders, X } from 'lucide-react';
import type { PrimarySettingsSection } from '@shared/types/ipc';
import { useApp } from '../context/AppContext';
import { Button } from '../components/ui/Button';
import { AutoRecordingTab } from './settings/AutoRecordingTab';
import { GeneralPermissionsTab } from './settings/GeneralPermissionsTab';
import { ModelsTab } from './settings/ModelsTab';
import { TemplatesTab } from './settings/TemplatesTab';

const NAV_ITEMS: ReadonlyArray<{
  id: PrimarySettingsSection;
  label: string;
  Icon: typeof Sliders;
}> = [
  { id: 'general', label: '通用与权限', Icon: Sliders },
  { id: 'models', label: '模型', Icon: Cpu },
  { id: 'recording', label: '自动录制', Icon: Radio },
  { id: 'templates', label: '纪要模板', Icon: FileText },
];

export function SettingsModalContent({ onClose }: { onClose?: () => void }) {
  const {
    settingsSection,
    setSettingsSection,
    openStorageDir,
    needsPermAttention,
    needsAiAttention,
  } = useApp();

  return (
    <div className="settings-modal" role="dialog" aria-modal="true" aria-label="设置">
      <div className="settings-modal-head">
        <span className="settings-modal-title">设置</span>
        <div className="settings-modal-head-actions">
          <Button variant="secondary" size="xs" onClick={() => void openStorageDir()}>
            打开数据目录
          </Button>
          {onClose && (
            <button
              type="button"
              className="settings-modal-close"
              aria-label="关闭设置"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      <div className="settings-modal-body">
        <nav className="settings-modal-nav" aria-label="设置分类">
          {NAV_ITEMS.map(({ id, label, Icon }) => {
            const active = settingsSection === id;
            const showDot =
              (id === 'general' && needsPermAttention) ||
              (id === 'models' && needsAiAttention);
            return (
              <button
                key={id}
                type="button"
                className={`settings-nav-item ${active ? 'is-active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => setSettingsSection(id)}
              >
                <Icon size={15} strokeWidth={1.75} />
                <span className="settings-nav-label">{label}</span>
                {showDot && <span className="mm-dot mm-dot-warn" />}
              </button>
            );
          })}
        </nav>

        <div className="settings-modal-content">
          {settingsSection === 'general' && <GeneralPermissionsTab />}
          {settingsSection === 'models' && <ModelsTab />}
          {settingsSection === 'recording' && <AutoRecordingTab />}
          {settingsSection === 'templates' && <TemplatesTab />}
        </div>
      </div>
    </div>
  );
}

export function SettingsModal() {
  const { closeSettings } = useApp();

  return (
    <div
      className="settings-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
    >
      <SettingsModalContent onClose={closeSettings} />
    </div>
  );
}
