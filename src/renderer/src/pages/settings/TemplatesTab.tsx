import { Copy, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { PromptTemplate } from '@shared/types/llm';
import { useApp } from '../../context/AppContext';
import { useSettings } from '../../context/SettingsContext';
import { Button } from '../../components/ui/Button';

const PLACEHOLDERS = [
  '{{transcript}}',
  '{{meeting_title}}',
  '{{speakers}}',
  '{{keyframes}}',
] as const;

export function TemplatesTab() {
  const { refreshStatus, pushToast } = useApp();
  const { templates, defaultTemplateId, refreshTemplates, setDefaultTemplate } = useSettings();

  const [previewId, setPreviewId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [systemDraft, setSystemDraft] = useState('');
  const [userDraft, setUserDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const openNewEditor = () => {
    setEditingId(null);
    setNameDraft('');
    setDescDraft('');
    setSystemDraft('你是严谨的中文会议纪要助手。请基于逐字稿提炼结论、议题章节与待办事项。');
    setUserDraft('会议：{{meeting_title}}\n发言人：{{speakers}}\n\n逐字稿：\n{{transcript}}');
    setEditorOpen(true);
  };

  const openEditEditor = (tpl: PromptTemplate) => {
    setEditingId(tpl.id);
    setNameDraft(tpl.name);
    setDescDraft(tpl.description || '');
    setSystemDraft(tpl.systemPrompt);
    setUserDraft(tpl.userPromptTemplate);
    setEditorOpen(true);
  };

  const handleSave = async () => {
    if (!window.meetmind || !nameDraft.trim() || !userDraft.trim()) {
      pushToast('请填写模板名称与用户提示词', 'warn');
      return;
    }
    setSaving(true);
    try {
      await window.meetmind.upsertTemplate({
        id: editingId ?? undefined,
        name: nameDraft.trim(),
        description: descDraft.trim(),
        systemPrompt: systemDraft.trim(),
        userPromptTemplate: userDraft.trim(),
      });
      await refreshTemplates();
      setEditorOpen(false);
      pushToast('模板已保存', 'ok');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '保存模板失败', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (tpl: PromptTemplate) => {
    if (!window.meetmind) return;
    try {
      await window.meetmind.duplicateTemplate(tpl.id, `${tpl.name} 副本`);
      await refreshTemplates();
      pushToast('已复制模板', 'ok');
    } catch {
      pushToast('复制模板失败', 'danger');
    }
  };

  const handleDelete = async (tplId: string) => {
    if (!window.meetmind) return;
    try {
      const res = await window.meetmind.deleteTemplate(tplId);
      setConfirmDeleteId(null);
      if (res.deleted) {
        await refreshTemplates();
        refreshStatus();
        pushToast('已删除模板', 'ok');
      } else {
        pushToast('内置模板受保护不可删除', 'warn');
      }
    } catch {
      pushToast('删除模板失败', 'danger');
    }
  };

  return (
    <div className="flat-section">
      <div className="row-between" style={{ paddingBottom: 10, borderBottom: '1px solid var(--border)' }}>
        <span style={{ fontSize: 13.5, fontWeight: 600 }}>纪要模板</span>
        <Button variant="secondary" size="xs" onClick={openNewEditor}>
          <Plus size={12} />
          新建模板
        </Button>
      </div>

      {editorOpen && (
        <div className="dsh-add-card">
          <div className="dsh-grid-2">
            <div className="mm-field">
              <label className="mm-field-label">模板名称</label>
              <input
                type="text"
                className="mm-input mm-input-sm"
                placeholder="例如 客户访谈总结"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
              />
            </div>
            <div className="mm-field">
              <label className="mm-field-label">简要说明</label>
              <input
                type="text"
                className="mm-input mm-input-sm"
                placeholder="适用场景"
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
              />
            </div>
          </div>

          <div className="mm-field">
            <label className="mm-field-label">系统提示词 (System)</label>
            <textarea
              className="mm-textarea"
              rows={2}
              value={systemDraft}
              onChange={(e) => setSystemDraft(e.target.value)}
            />
          </div>

          <div className="mm-field">
            <div className="row-between">
              <label className="mm-field-label">用户提示词模板</label>
              <div className="mm-chip-row">
                {PLACEHOLDERS.map((ph) => (
                  <button
                    key={ph}
                    type="button"
                    className="mm-chip mono"
                    style={{ cursor: 'pointer', fontSize: 11 }}
                    onClick={() => setUserDraft((prev) => `${prev}${prev.endsWith('\n') || !prev ? '' : ' '}${ph}`)}
                  >
                    {ph}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              className="mm-textarea mono"
              rows={5}
              value={userDraft}
              onChange={(e) => setUserDraft(e.target.value)}
            />
          </div>

          <div className="dsh-card-footer">
            <Button variant="secondary" size="xs" onClick={() => setEditorOpen(false)}>
              取消
            </Button>
            <Button variant="primary" size="xs" disabled={saving} onClick={() => void handleSave()}>
              保存模板
            </Button>
          </div>
        </div>
      )}

      <div>
        {templates.map((tpl) => {
          const isDefault = tpl.id === defaultTemplateId;
          const isPreviewing = previewId === tpl.id;
          return (
            <div key={tpl.id} className="provider-row-wrap">
              <div className="provider-row">
                <div className="flat-row-main">
                  <div className="flat-row-title">
                    <span>{tpl.name}</span>
                    {isDefault && <span className="mm-badge mm-badge-neutral">默认</span>}
                  </div>
                  {tpl.description && <div className="flat-row-desc">{tpl.description}</div>}
                </div>
                <div className="flat-row-actions">
                  {!isDefault && (
                    <button
                      type="button"
                      className="mm-btn-link"
                      onClick={() => void setDefaultTemplate(tpl.id)}
                    >
                      设默认
                    </button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setPreviewId(isPreviewing ? null : tpl.id)}
                  >
                    {isPreviewing ? '收起' : '预览'}
                  </Button>
                  {!tpl.isBuiltin && (
                    <Button variant="secondary" size="xs" onClick={() => openEditEditor(tpl)}>
                      编辑
                    </Button>
                  )}
                  <button
                    type="button"
                    className="sidebar-icon-btn"
                    title="复制模板"
                    aria-label="复制模板"
                    onClick={() => void handleDuplicate(tpl)}
                  >
                    <Copy size={13} />
                  </button>
                  {!tpl.isBuiltin &&
                    (confirmDeleteId === tpl.id ? (
                      <Button
                        variant="danger"
                        size="xs"
                        onClick={() => void handleDelete(tpl.id)}
                      >
                        确认删除
                      </Button>
                    ) : (
                      <button
                        type="button"
                        className="sidebar-icon-btn danger-text"
                        title="删除模板"
                        aria-label="删除模板"
                        onClick={() => setConfirmDeleteId(tpl.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    ))}
                </div>
              </div>

              {isPreviewing && (
                <div style={{ paddingBottom: 14 }}>
                  <pre className="template-preview">{tpl.userPromptTemplate}</pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
