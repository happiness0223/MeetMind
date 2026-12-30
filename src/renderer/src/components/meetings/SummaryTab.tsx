import { Check, Copy, Loader2, Pin, RefreshCw, Square, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { AppReadinessSnapshot, SettingsSection } from '@shared/types/ipc';
import type { PromptTemplate } from '@shared/types/llm';
import type { MeetingRecord, SummaryVersion } from '@shared/types/meeting';
import type { ParsedTimestampAnchor } from '@shared/utils/timestamp-anchors';
import { useApp } from '../../context/AppContext';
import { useSettings } from '../../context/SettingsContext';
import type { SummaryStreamState } from '../../hooks/useMeetingDetailSync';
import { formatDateTime } from '../../utils/format';
import { SafeMarkdown } from '../SafeMarkdown';
import { Button } from '../ui/Button';
import { SelectMenu, type SelectMenuOption } from '../ui/SelectMenu';
import { SetupGuideEmptyState } from './SetupGuideEmptyState';

interface SummaryTabProps {
  meeting: MeetingRecord;
  summaries: SummaryVersion[];
  hasSegments: boolean;
  readiness?: AppReadinessSnapshot;
  streamState: SummaryStreamState;
  latestSummaryId: string | null;
  selectedVersionId?: string | null;
  onSelectVersionId?: (versionId: string | null) => void;
  onConsumeLatestSummaryId?: () => void;
  templates: PromptTemplate[];
  onGenerate: (params: { templateId: string; preferredModelRowId?: string | null }) => void;
  onCancelStream: () => void;
  onTogglePin: (summaryId: string, nextPinned: boolean) => void;
  onDeleteVersion: (summaryId: string) => void;
  onSeekAnchor: (anchor: ParsedTimestampAnchor) => void;
  onConfigured: () => void;
  onOpenSettings: (section: SettingsSection) => void;
}

const DEFAULT_MODEL_VALUE = '__default__';

export function SummaryTab({
  meeting,
  summaries,
  hasSegments,
  readiness,
  streamState,
  latestSummaryId,
  selectedVersionId: controlledVersionId,
  onSelectVersionId,
  onConsumeLatestSummaryId,
  templates,
  onGenerate,
  onCancelStream,
  onTogglePin,
  onDeleteVersion,
  onSeekAnchor,
  onConfigured,
  onOpenSettings,
}: SummaryTabProps) {
  const { pushToast } = useApp();
  const { llmProviders, llmModels } = useSettings();

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    readiness?.defaultTemplateId || templates[0]?.id || 'tpl-general',
  );
  const [selectedModelRowId, setSelectedModelRowId] = useState<string>(DEFAULT_MODEL_VALUE);
  const [internalVersionId, setInternalVersionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const selectedVersionId = controlledVersionId !== undefined ? controlledVersionId : internalVersionId;
  const setSelectedVersionId = (next: string | null) => {
    if (onSelectVersionId) onSelectVersionId(next);
    else setInternalVersionId(next);
  };

  useEffect(() => {
    if (templates.length > 0 && !templates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId(readiness?.defaultTemplateId || templates[0].id);
    }
  }, [templates, selectedTemplateId, readiness?.defaultTemplateId]);

  useEffect(() => {
    setConfirmDeleteId(null);
    if (latestSummaryId) {
      setSelectedVersionId(latestSummaryId);
      onConsumeLatestSummaryId?.();
    } else if (summaries.length > 0) {
      if (!selectedVersionId || !summaries.some((s) => s.id === selectedVersionId)) {
        setSelectedVersionId(summaries[0].id);
      }
    } else if (selectedVersionId !== null) {
      setSelectedVersionId(null);
    }
  }, [meeting.id, summaries, latestSummaryId, selectedVersionId, onConsumeLatestSummaryId]);

  const activeSummary: SummaryVersion | null = useMemo(() => {
    if (summaries.length === 0) return null;
    if (selectedVersionId) {
      const found = summaries.find((s) => s.id === selectedVersionId);
      if (found) return found;
    }
    return summaries[0];
  }, [summaries, selectedVersionId]);

  const templateOptions: SelectMenuOption[] = useMemo(
    () => templates.map((tpl) => ({ value: tpl.id, label: tpl.name })),
    [templates],
  );

  const versionOptions: SelectMenuOption[] = useMemo(
    () =>
      summaries.map((ver, idx) => ({
        value: ver.id,
        label: `${ver.isPinned ? '★ ' : ''}v${ver.versionNo}${idx === 0 ? ' · 最新' : ''}`,
        sublabel: idx === 0 ? undefined : formatDateTime(ver.createdAt),
      })),
    [summaries],
  );

  const modelOptions: SelectMenuOption[] = useMemo(() => {
    const providerMap = new Map(llmProviders.map((p) => [p.id, p]));
    const opts: SelectMenuOption[] = [{ value: DEFAULT_MODEL_VALUE, label: '默认模型' }];
    const enabledModels = llmModels.filter((m) => {
      const p = providerMap.get(m.providerId);
      return m.isEnabled && p?.isEnabled;
    });
    enabledModels.sort((a, b) => {
      const pa = providerMap.get(a.providerId)?.name ?? '';
      const pb = providerMap.get(b.providerId)?.name ?? '';
      return pa.localeCompare(pb) || a.modelId.localeCompare(b.modelId);
    });
    for (const m of enabledModels) {
      const provider = providerMap.get(m.providerId);
      opts.push({
        value: m.id,
        label: m.displayName || m.modelId,
        group: provider?.name ?? m.providerId,
      });
    }
    return opts;
  }, [llmProviders, llmModels]);

  useEffect(() => {
    if (
      selectedModelRowId !== DEFAULT_MODEL_VALUE &&
      !modelOptions.some((o) => o.value === selectedModelRowId)
    ) {
      setSelectedModelRowId(DEFAULT_MODEL_VALUE);
    }
  }, [modelOptions, selectedModelRowId]);

  const isSpeakerStale =
    !streamState.isStreaming &&
    activeSummary != null &&
    activeSummary.speakerRevisionSnapshot < meeting.speakerRevision;

  const llmReady = readiness != null ? readiness.llmReady : true;

  const triggerGenerate = () => {
    if (!selectedTemplateId) return;
    onGenerate({
      templateId: selectedTemplateId,
      preferredModelRowId:
        selectedModelRowId === DEFAULT_MODEL_VALUE ? null : selectedModelRowId,
    });
  };

  const handleCopy = async () => {
    if (!activeSummary) return;
    try {
      await navigator.clipboard.writeText(activeSummary.contentMd);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      pushToast('复制纪要失败，请检查剪贴板权限', 'warn');
    }
  };

  if (meeting.status === 'recording') {
    return <SetupGuideEmptyState variant="recording_active" />;
  }

  return (
    <div className="summary-tab">
      <div className="summary-scroll">
        {streamState.resetNotice && (
          <div className="summary-notice">{streamState.resetNotice}</div>
        )}

        {streamState.errorMessage && (
          <div className="summary-notice is-danger">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span>{streamState.errorMessage}</span>
              <span className="small muted">
                可在下方切换其他模型后重试，或前往模型设置开启「允许自动故障切换」。
              </span>
            </div>
            <div className="btn-row" style={{ flexShrink: 0 }}>
              <button
                type="button"
                className="mm-btn-link"
                onClick={() => onOpenSettings('models')}
              >
                模型设置
              </button>
              <button
                type="button"
                className="mm-btn-link"
                disabled={!llmReady || !hasSegments}
                onClick={triggerGenerate}
              >
                重试
              </button>
            </div>
          </div>
        )}

        {isSpeakerStale && (
          <div className="summary-notice">
            <span>发言人姓名已更新，可重新生成以同步最新称呼。</span>
            <button
              type="button"
              className="mm-btn-link"
              disabled={!llmReady || !hasSegments}
              onClick={triggerGenerate}
            >
              同步刷新纪要
            </button>
          </div>
        )}

        {streamState.isStreaming ? (
          <div className="reading-canvas">
            <div className="summary-stream-label">
              <Loader2 size={12} className="spin" />
              <span>
                {streamState.stageMessage || '正在生成纪要…'}
                {streamState.activeCandidateLabel
                  ? `（${streamState.activeCandidateLabel}）`
                  : ''}
              </span>
            </div>
            <SafeMarkdown content={streamState.contentMd || ''} onSeekAnchor={onSeekAnchor} />
            <span className="stream-cursor" aria-hidden="true" />
          </div>
        ) : activeSummary ? (
          <div className="reading-canvas">
            <SafeMarkdown content={activeSummary.contentMd} onSeekAnchor={onSeekAnchor} />
          </div>
        ) : !llmReady ? (
          <SetupGuideEmptyState
            variant="needs_setup"
            onConfigured={onConfigured}
            onOpenSettings={onOpenSettings}
          />
        ) : !hasSegments ? (
          readiness && !readiness.asrReady ? (
            <SetupGuideEmptyState
              variant="needs_asr"
              detailText={readiness.asrIssueReason ? `当前纪要模型已就绪；${readiness.asrIssueReason} 请前往「设置 → 模型 → 辅助模型」配置硅基流动、Groq、OpenAI 或自定义转写接口。` : undefined}
              onOpenSettings={onOpenSettings}
            />
          ) : (
            <div className="media-placeholder">转写完成后将自动生成会议纪要。</div>
          )
        ) : (
          <SetupGuideEmptyState
            variant="ready_to_summarize"
            onPrimaryAction={triggerGenerate}
          />
        )}
      </div>

      {/* Quiet Bottom DSH Utility Bar */}
      <div className="summary-dock">
        <div className="summary-dock-left">
          <SelectMenu
            value={selectedTemplateId}
            options={templateOptions}
            placement="top"
            variant="ghost"
            size="xs"
            disabled={streamState.isStreaming}
            ariaLabel="纪要模板"
            onChange={setSelectedTemplateId}
            footerAction={{
              label: '管理模板…',
              onClick: () => onOpenSettings('templates'),
            }}
          />

          {!streamState.isStreaming && summaries.length > 1 && activeSummary && (
            <SelectMenu
              value={activeSummary.id}
              options={versionOptions}
              placement="top"
              variant="ghost"
              size="xs"
              ariaLabel="历史版本"
              onChange={(val) => {
                setSelectedVersionId(val);
                setConfirmDeleteId(null);
              }}
            />
          )}

          {!streamState.isStreaming && activeSummary && (
            <>
              <button
                type="button"
                className="sidebar-icon-btn"
                title={copied ? '已复制' : '复制 Markdown'}
                aria-label="复制纪要"
                onClick={() => void handleCopy()}
              >
                {copied ? <Check size={14} className="ok-text" /> : <Copy size={14} />}
              </button>

              <button
                type="button"
                className="sidebar-icon-btn"
                style={activeSummary.isPinned ? { color: 'var(--accent)' } : undefined}
                title={activeSummary.isPinned ? '取消置顶保护' : '置顶保护此版本'}
                aria-label={activeSummary.isPinned ? '取消置顶保护' : '置顶保护此版本'}
                onClick={() => onTogglePin(activeSummary.id, !activeSummary.isPinned)}
              >
                <Pin size={14} />
              </button>

              {summaries.length > 1 && !activeSummary.isPinned &&
                (confirmDeleteId === activeSummary.id ? (
                  <Button
                    variant="danger"
                    size="xs"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      onDeleteVersion(activeSummary.id);
                    }}
                  >
                    确认删
                  </Button>
                ) : (
                  <button
                    type="button"
                    className="sidebar-icon-btn"
                    title="删除此版本"
                    aria-label="删除此历史版本"
                    onClick={() => setConfirmDeleteId(activeSummary.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                ))}
            </>
          )}
        </div>

        <div className="summary-dock-right">
          <SelectMenu
            value={selectedModelRowId}
            options={modelOptions}
            placement="top"
            align="right"
            variant="ghost"
            size="xs"
            disabled={streamState.isStreaming}
            ariaLabel="选择生成模型"
            onChange={setSelectedModelRowId}
            footerAction={{
              label: '+ 添加模型提供商…',
              onClick: () => onOpenSettings('models'),
            }}
          />

          {streamState.isStreaming ? (
            <Button variant="secondary" size="xs" onClick={onCancelStream}>
              <Square size={10} />
              停止
            </Button>
          ) : (
            <Button
              variant="primary"
              size="xs"
              disabled={!hasSegments || !llmReady}
              onClick={triggerGenerate}
            >
              <RefreshCw size={11} />
              {activeSummary ? '重新生成' : '生成纪要'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
