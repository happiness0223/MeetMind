import {
  Film,
  Info,
  Loader2,
  Music,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ImportMediaProgressEvent,
  ImportMediaResult,
  PickedMediaFileInfo,
} from '@shared/types/ipc';
import type { PromptTemplate } from '@shared/types/llm';
import { useApp } from '../../context/AppContext';
import { formatBytes, formatDuration } from '../../utils/format';
import { Button } from '../ui/Button';
import { SelectMenu, type SelectMenuOption } from '../ui/SelectMenu';
import { Switch } from '../ui/Switch';

interface StagedImportItem extends PickedMediaFileInfo {
  title: string;
}

interface ImportMediaModalProps {
  open: boolean;
  initialFiles?: PickedMediaFileInfo[];
  templates: PromptTemplate[];
  defaultTemplateId?: string;
  onClose: () => void;
  onImported: (result: ImportMediaResult) => void;
}

function deriveDefaultTitle(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '').trim() || '本地导入会议';
}

function formatImportStageLabel(stage: ImportMediaProgressEvent['stage']): string {
  switch (stage) {
    case 'probing':
      return '正在探测媒体信息…';
    case 'extracting_audio':
      return '正在提取 16kHz 标准音轨…';
    case 'preparing_video':
      return '正在封装原视频文件…';
    case 'finalizing':
      return '正在写入会议记录…';
  }
}

const EXPECTED_SPEAKER_OPTIONS: ReadonlyArray<SelectMenuOption> = [
  { value: '0', label: '自动识别（默认）' },
  { value: '2', label: '2 人' },
  { value: '3', label: '3 人' },
  { value: '4', label: '4 人' },
  { value: '5', label: '5 人' },
  { value: '6', label: '6 人' },
];

export function ImportMediaModal({
  open,
  initialFiles,
  templates,
  defaultTemplateId,
  onClose,
  onImported,
}: ImportMediaModalProps) {
  const { registerModalLayer, pushToast } = useApp();

  const [items, setItems] = useState<StagedImportItem[]>([]);
  const [templateId, setTemplateId] = useState<string>(
    defaultTemplateId || templates[0]?.id || 'tpl-general',
  );
  const [keepSourceVideo, setKeepSourceVideo] = useState(true);
  const [extractKeyframes, setExtractKeyframes] = useState(true);
  const [enableDiarization, setEnableDiarization] = useState(true);
  const [expectedSpeakers, setExpectedSpeakers] = useState('0');
  const [autoAnalyze, setAutoAnalyze] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [picking, setPicking] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportMediaProgressEvent | null>(null);

  useEffect(() => {
    if (!open) return;
    return registerModalLayer();
  }, [open, registerModalLayer]);

  useEffect(() => {
    if (!open) {
      setItems([]);
      setDragOver(false);
      setImporting(false);
      setProgress(null);
      return;
    }
    setTemplateId(defaultTemplateId || templates[0]?.id || 'tpl-general');
    setKeepSourceVideo(true);
    setExtractKeyframes(true);
    setEnableDiarization(true);
    setExpectedSpeakers('0');
    setAutoAnalyze(true);
  }, [open, defaultTemplateId, templates]);

  const mergePickedFiles = useCallback((picked: PickedMediaFileInfo[]) => {
    if (picked.length === 0) return;
    setItems((prev) => {
      const seen = new Set(prev.map((p) => p.filePath));
      const additions: StagedImportItem[] = [];
      for (const file of picked) {
        if (seen.has(file.filePath)) continue;
        seen.add(file.filePath);
        additions.push({
          ...file,
          title: deriveDefaultTitle(file.fileName),
        });
      }
      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
  }, []);

  useEffect(() => {
    if (open && initialFiles && initialFiles.length > 0) {
      mergePickedFiles(initialFiles);
    }
  }, [open, initialFiles, mergePickedFiles]);

  useEffect(() => {
    if (!open || !window.meetmind?.onImportMediaProgress) return;
    return window.meetmind.onImportMediaProgress((evt) => {
      setProgress(evt);
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, importing, onClose]);

  const templateOptions: SelectMenuOption[] = useMemo(
    () =>
      templates.length > 0
        ? templates.map((t) => ({ value: t.id, label: t.name }))
        : [{ value: 'tpl-general', label: '通用结构化纪要' }],
    [templates],
  );

  const hasVideoItem = useMemo(() => items.some((it) => it.kind === 'video'), [items]);

  const handlePickFiles = async () => {
    if (!window.meetmind?.pickMediaFiles || picking || importing) return;
    setPicking(true);
    try {
      const picked = await window.meetmind.pickMediaFiles();
      mergePickedFiles(picked);
    } catch (err) {
      pushToast(err instanceof Error ? `选择文件失败：${err.message}` : '选择文件失败', 'danger');
    } finally {
      setPicking(false);
    }
  };

  const handleDropFiles = async (fileList: FileList) => {
    if (!window.meetmind || importing) return;
    const paths: string[] = [];
    for (const f of Array.from(fileList)) {
      const p = window.meetmind.getPathForFile(f);
      if (p) paths.push(p);
    }
    if (paths.length === 0) {
      pushToast('未能读取拖拽文件路径，请点击区域选择文件', 'warn');
      return;
    }
    try {
      const inspected = await window.meetmind.inspectMediaFiles(paths);
      mergePickedFiles(inspected.files);
      if (inspected.rejected.length > 0) {
        pushToast(
          `已跳过不支持的文件：${inspected.rejected.slice(0, 2).join('、')}`,
          'warn',
        );
      }
    } catch (err) {
      pushToast(err instanceof Error ? `读取文件失败：${err.message}` : '读取文件失败', 'danger');
    }
  };

  const handleConfirmImport = async () => {
    if (!window.meetmind?.importMediaFiles || items.length === 0 || importing) return;
    setImporting(true);
    setProgress({
      index: 0,
      total: items.length,
      fileName: items[0].fileName,
      stage: 'probing',
      progressPct: 5,
    });
    try {
      const result = await window.meetmind.importMediaFiles({
        items: items.map((it) => ({
          filePath: it.filePath,
          title: it.title.trim() || deriveDefaultTitle(it.fileName),
        })),
        options: {
          templateId,
          keepSourceVideo,
          extractKeyframes: keepSourceVideo && extractKeyframes,
          enableDiarization,
          expectedSpeakers:
            enableDiarization && Number(expectedSpeakers) > 0
              ? Number(expectedSpeakers)
              : undefined,
          autoAnalyze,
        },
      });
      onImported(result);
    } catch (err) {
      pushToast(err instanceof Error ? `导入失败：${err.message}` : '导入失败', 'danger');
      setImporting(false);
      setProgress(null);
    }
  };

  if (!open) return null;

  return (
    <div
      className="settings-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !importing) {
          onClose();
        }
      }}
    >
      <div
        className="import-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-media-modal-title"
      >
        <div className="import-modal-head">
          <div>
            <h2 id="import-media-modal-title" className="import-modal-title">
              导入会议视频 / 录音
            </h2>
            <p className="import-modal-subtitle">
              上传本地录屏或录音文件，自动转写逐字稿并生成结构化会议纪要
            </p>
          </div>
          <button
            type="button"
            className="settings-modal-close"
            disabled={importing}
            aria-label="关闭导入窗口"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="import-modal-body">
          <div
            role="button"
            tabIndex={0}
            className={`import-dropzone ${dragOver ? 'is-dragover' : ''} ${importing ? 'is-disabled' : ''}`}
            onClick={() => void handlePickFiles()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void handlePickFiles();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!importing) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setDragOver(false);
              if (!importing && e.dataTransfer?.files?.length) {
                void handleDropFiles(e.dataTransfer.files);
              }
            }}
          >
            <div className="import-dropzone-icon">
              {picking ? <Loader2 size={18} className="spin" /> : <Upload size={18} />}
            </div>
            <div className="import-dropzone-title">
              点击选择本地文件，或将音视频拖拽到此处
            </div>
            <div className="import-dropzone-hint">
              视频：MP4 / MOV / MKV / WebM · 音频：M4A / MP3 / WAV / AAC / FLAC / OGG
            </div>
          </div>

          {items.length > 0 && (
            <div className="import-queue-section">
              <div className="row-between">
                <span className="small muted">待导入文件 ({items.length})</span>
                {!importing && (
                  <button
                    type="button"
                    className="mm-btn-link is-danger"
                    onClick={() => setItems([])}
                  >
                    清空列表
                  </button>
                )}
              </div>

              <div className="import-queue-list">
                {items.map((item) => (
                  <div key={item.filePath} className="import-queue-card">
                    <div
                      className={`import-kind-badge ${
                        item.kind === 'video' ? 'is-video' : 'is-audio'
                      }`}
                    >
                      {item.kind === 'video' ? <Film size={15} /> : <Music size={15} />}
                    </div>
                    <div className="import-queue-main">
                      <input
                        type="text"
                        className="mm-input mm-input-sm"
                        value={item.title}
                        maxLength={120}
                        disabled={importing}
                        placeholder="输入会议标题…"
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setItems((prev) =>
                            prev.map((row) =>
                              row.filePath === item.filePath ? { ...row, title: nextVal } : row,
                            ),
                          );
                        }}
                      />
                      <div className="import-queue-meta">
                        <span>{item.kind === 'video' ? '会议视频' : '会议录音'}</span>
                        <span>·</span>
                        <span className="truncate">{item.fileName}</span>
                        <span>·</span>
                        <span className="mono">{formatBytes(item.sizeBytes)}</span>
                        {item.durationMs != null && item.durationMs > 0 && (
                          <>
                            <span>·</span>
                            <span className="mono">{formatDuration(item.durationMs)}</span>
                          </>
                        )}
                      </div>
                    </div>
                    {!importing && (
                      <button
                        type="button"
                        className="sidebar-icon-btn"
                        aria-label={`移除 ${item.fileName}`}
                        title="移除此文件"
                        onClick={() =>
                          setItems((prev) =>
                            prev.filter((row) => row.filePath !== item.filePath),
                          )
                        }
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="import-options-box">
            <div className="import-option-row">
              <div className="flat-row-main">
                <div className="flat-row-title">纪要模板</div>
                <div className="flat-row-desc">转写完成后自动按此模板生成结构化纪要</div>
              </div>
              <SelectMenu
                value={templateId}
                options={templateOptions}
                size="sm"
                align="right"
                disabled={importing}
                ariaLabel="选择纪要模板"
                onChange={setTemplateId}
              />
            </div>

            {hasVideoItem && (
              <>
                <div className="import-option-row">
                  <div className="flat-row-main">
                    <div className="flat-row-title">保留原视频供同步回放</div>
                    <div className="flat-row-desc">
                      关闭后仅提取 16kHz 音频轨道，不复制大体积原视频以节省磁盘空间
                    </div>
                  </div>
                  <Switch
                    size="sm"
                    checked={keepSourceVideo}
                    disabled={importing}
                    ariaLabel="保留原视频供同步回放"
                    onChange={(checked) => {
                      setKeepSourceVideo(checked);
                      if (!checked) setExtractKeyframes(false);
                    }}
                  />
                </div>

                <div
                  className={`import-option-row ${!keepSourceVideo ? 'is-muted' : ''}`}
                >
                  <div className="flat-row-main">
                    <div className="flat-row-title">
                      <span>提取 PPT / 共享画面关键帧</span>
                      <span className="mm-badge mm-badge-accent">视频专属</span>
                    </div>
                    <div className="flat-row-desc">
                      自动识别翻页画面并关联时间戳，供视觉模型结合图表生成纪要
                    </div>
                  </div>
                  <Switch
                    size="sm"
                    checked={keepSourceVideo && extractKeyframes}
                    disabled={importing || !keepSourceVideo}
                    ariaLabel="提取关键帧"
                    onChange={setExtractKeyframes}
                  />
                </div>
              </>
            )}

            <div className="import-option-row">
              <div className="flat-row-main">
                <div className="flat-row-title">区分多位发言人（声纹分离）</div>
                <div className="flat-row-desc">
                  导入文件为单轨混音，将自动聚类为「发言人 A / B」，转写后支持一键改名
                </div>
              </div>
              <Switch
                size="sm"
                checked={enableDiarization}
                disabled={importing}
                ariaLabel="区分多位发言人"
                onChange={setEnableDiarization}
              />
            </div>

            {enableDiarization && (
              <div className="import-option-row">
                <div className="flat-row-main">
                  <div className="flat-row-title">预计发言人数</div>
                  <div className="flat-row-desc">
                    若已知参会人数（如双人访谈选 2 人），可进一步提升声纹归类准确度
                  </div>
                </div>
                <SelectMenu
                  value={expectedSpeakers}
                  options={[...EXPECTED_SPEAKER_OPTIONS]}
                  size="sm"
                  align="right"
                  disabled={importing}
                  ariaLabel="预计发言人数"
                  onChange={setExpectedSpeakers}
                />
              </div>
            )}

            <div className="import-option-row">
              <div className="flat-row-main">
                <div className="flat-row-title">导入后立即自动转写并生成纪要</div>
                <div className="flat-row-desc">
                  关闭时仅保存为待整理记录，稍后可在详情页手动点击「开始整理」
                </div>
              </div>
              <Switch
                size="sm"
                checked={autoAnalyze}
                disabled={importing}
                ariaLabel="导入后立即自动转写并生成纪要"
                onChange={setAutoAnalyze}
              />
            </div>
          </div>

          {importing && progress ? (
            <div className="import-progress-card" role="status">
              <div className="row-between small">
                <span className="row-inline truncate">
                  <Loader2 size={13} className="spin" />
                  <span className="truncate">
                    ({progress.index + 1}/{progress.total}) {progress.fileName} ·{' '}
                    {formatImportStageLabel(progress.stage)}
                  </span>
                </span>
                <span className="mono muted">{progress.progressPct}%</span>
              </div>
              <div className="local-model-progress-track">
                <div
                  className="local-model-progress-fill"
                  style={{ width: `${Math.max(6, progress.progressPct)}%` }}
                />
              </div>
            </div>
          ) : (
            <div className="import-footnote">
              <Info size={13} />
              <span>不会修改原文件；导入后由 FFmpeg 提取 16kHz 音频进入现有转写与纪要流水线。</span>
            </div>
          )}
        </div>

        <div className="import-modal-footer">
          <span className="small muted">
            {items.length === 0
              ? '请先选择至少 1 个视频或录音文件'
              : hasVideoItem && keepSourceVideo
                ? '将提取 16kHz 音频并保留可回放视频'
                : '将提取 16kHz 标准音频进入纯音频模式'}
          </span>
          <div className="btn-row">
            <Button variant="secondary" size="sm" disabled={importing} onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={items.length === 0 || importing}
              onClick={() => void handleConfirmImport()}
            >
              {importing && <Loader2 size={13} className="spin" />}
              {importing
                ? '正在导入…'
                : autoAnalyze
                  ? `开始导入并分析${items.length > 0 ? ` (${items.length})` : ''}`
                  : `仅导入文件${items.length > 0 ? ` (${items.length})` : ''}`}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
