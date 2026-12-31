import { ChevronDown, ChevronRight, Eye, EyeOff, Loader2, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ASR_PROVIDER_PRESETS, findAsrProviderPreset } from '@shared/presets/asr-providers';
import { LLM_PROVIDER_PRESETS, findProviderPreset } from '@shared/presets/llm-providers';
import { LOCAL_MODEL_PACKS } from '@shared/presets/local-models';
import type {
  AsrEngineMode,
  AsrLanguage,
  AsrProviderView,
  DiarizationSensitivity,
  LocalModelPack,
  LocalModelStatusView,
  ModelDownloadMirror,
} from '@shared/types/asr';
import type { DiscoveredModel, LlmModelView, LlmProtocol, LlmProviderView } from '@shared/types/llm';
import { useApp } from '../../context/AppContext';
import { useSettings } from '../../context/SettingsContext';
import { Button } from '../../components/ui/Button';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { SelectMenu, type SelectMenuOption } from '../../components/ui/SelectMenu';
import { Switch } from '../../components/ui/Switch';
import { ModelPickerModal } from './ModelPickerModal';

type AddCardMode = 'preset' | 'custom';

interface HeaderRow {
  id: string;
  key: string;
  value: string;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const PROTOCOL_OPTIONS: ReadonlyArray<SelectMenuOption<LlmProtocol>> = [
  { value: 'openai_compatible', label: 'OpenAI Chat Completions' },
  { value: 'gemini_native', label: 'Google Gemini Native' },
  { value: 'anthropic_native', label: 'Anthropic Messages' },
];

const THIRD_PARTY_PRESETS = LLM_PROVIDER_PRESETS.filter((p) => p.presetKey !== 'custom');

const LOCAL_MODEL_META: Partial<
  Record<LocalModelPack['id'], { title: string; badge: string; desc: string }>
> = {
  sensevoice_small_int8: {
    title: 'SenseVoice-Small 离线转写',
    badge: '必需 · ~239 MB',
    desc: '中英日韩粤多语种，纯本地 CPU 离线转写，音频不离机',
  },
  campp_speaker_sv: {
    title: 'CAM++ 声纹模型',
    badge: '推荐 · ~28 MB',
    desc: '区分远端参会人角色（发言人 A / B / C）',
  },
  pyannote_seg_3: {
    title: 'Pyannote 3.0 语音切分',
    badge: '可选 · ~6 MB',
    desc: '多人插话或重叠发言场景下进一步提升切分精度',
  },
};

const LOCAL_MODEL_ORDER: ReadonlyArray<LocalModelPack['id']> = [
  'sensevoice_small_int8',
  'campp_speaker_sv',
  'pyannote_seg_3',
];

const MIRROR_OPTIONS: ReadonlyArray<SelectMenuOption<ModelDownloadMirror>> = [
  { value: 'auto', label: '自动优选（ModelScope → HF-Mirror）' },
  { value: 'modelscope', label: 'ModelScope（魔搭社区）' },
  { value: 'hf_mirror', label: 'HF-Mirror（国内镜像）' },
  { value: 'github', label: 'GitHub Releases' },
];

const THREAD_OPTIONS: ReadonlyArray<SelectMenuOption<string>> = [
  { value: '2', label: '2 线程（低占用）' },
  { value: '4', label: '4 线程（推荐）' },
  { value: '6', label: '6 线程' },
  { value: '8', label: '8 线程（高性能）' },
];

const ASR_LANGUAGE_OPTIONS: ReadonlyArray<SelectMenuOption<AsrLanguage>> = [
  { value: 'zh', label: '中文优先（推荐）' },
  { value: 'auto', label: '多语种自动检测' },
  { value: 'en', label: '英文' },
  { value: 'yue', label: '粤语' },
  { value: 'ja', label: '日语' },
  { value: 'ko', label: '韩语' },
];

const DIARIZATION_SENSITIVITY_OPTIONS: ReadonlyArray<SelectMenuOption<DiarizationSensitivity>> = [
  { value: 'balanced', label: '标准（推荐）' },
  { value: 'conservative', label: '少拆分（适合远场/嘈杂）' },
  { value: 'sensitive', label: '精细区分（音色相近多人）' },
];

function parseGlossaryInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、;；\n]+/)) {
    const trimmed = part.trim().slice(0, 48);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

function formatBytesPerSec(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

export function ModelsTab() {
  const { status, refreshStatus, pushToast } = useApp();
  const {
    llmProviders,
    llmModels,
    fallbackChain,
    appSettings,
    asrSettings,
    asrProviders,
    localModels,
    downloadProgress,
    refreshAiAndAsr,
    refreshLocalModels,
    clearDownloadProgress,
    updateAppSettings,
    updateAsrSettings,
  } = useSettings();

  // Configured provider inline expand/edit state
  const [expandedProviderId, setExpandedProviderId] = useState<string | null>(null);
  const [editApiKey, setEditApiKey] = useState('');
  const [editKeyVisible, setEditKeyVisible] = useState(false);
  const [editBusy, setEditBusy] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [inlineModelDraft, setInlineModelDraft] = useState('');
  const [expandedModelOptionId, setExpandedModelOptionId] = useState<string | null>(null);
  const [fetchedForProvider, setFetchedForProvider] = useState<Record<string, DiscoveredModel[]>>({});
  const [pickerState, setPickerState] = useState<
    | null
    | { mode: 'draft'; providerName: string }
    | { mode: 'existing'; providerId: string; providerName: string }
  >(null);
  const [pickerSaving, setPickerSaving] = useState(false);

  // Single soft-gray DSH inline Add Provider card (collapsed by default)
  const [addCardOpen, setAddCardOpen] = useState(false);
  const [draftModelsOpen, setDraftModelsOpen] = useState(true);
  const [addMode, setAddMode] = useState<AddCardMode>('preset');
  const [presetKey, setPresetKey] = useState<string>('deepseek');
  const [customId, setCustomId] = useState('');
  const [customName, setCustomName] = useState('');
  const [customProtocol, setCustomProtocol] = useState<LlmProtocol>('openai_compatible');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [draftApiKey, setDraftApiKey] = useState('');
  const [draftKeyVisible, setDraftKeyVisible] = useState(false);
  const [draftModels, setDraftModels] = useState<string[]>([]);
  const [draftFetchedModels, setDraftFetchedModels] = useState<DiscoveredModel[]>([]);
  const [draftAddModelOpen, setDraftAddModelOpen] = useState(false);
  const [draftNewModelId, setDraftNewModelId] = useState('');
  const [draftAdvancedOpen, setDraftAdvancedOpen] = useState(false);
  const [draftBaseUrlOverride, setDraftBaseUrlOverride] = useState('');
  const [draftTimeoutSec, setDraftTimeoutSec] = useState('45');
  const [draftAllowLanHttp, setDraftAllowLanHttp] = useState(false);
  const [draftHeaders, setDraftHeaders] = useState<HeaderRow[]>([]);
  const [confirmOverwriteId, setConfirmOverwriteId] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState<string | null>(null);

  // Auxiliary ASR section
  const [customAsrOpen, setCustomAsrOpen] = useState(false);
  const [asrAdvOpen, setAsrAdvOpen] = useState(false);
  const [asrPresetKey, setAsrPresetKey] = useState<string>('siliconflow');
  const [asrName, setAsrName] = useState('');
  const [asrBaseUrl, setAsrBaseUrl] = useState('https://api.siliconflow.cn/v1');
  const [asrModelId, setAsrModelId] = useState('FunAudioLLM/SenseVoiceSmall');
  const [asrApiKey, setAsrApiKey] = useState('');
  const [asrBusy, setAsrBusy] = useState(false);
  const [glossaryDraft, setGlossaryDraft] = useState(() =>
    asrSettings.glossaryTerms.join('、'),
  );

  useEffect(() => {
    setGlossaryDraft(asrSettings.glossaryTerms.join('、'));
  }, [asrSettings.glossaryTerms]);

  const selectedPreset = useMemo(() => findProviderPreset(presetKey), [presetKey]);
  const presetOptions: SelectMenuOption[] = useMemo(() => {
    const regionOrder: Array<{ region: 'cn' | 'global' | 'local'; group: string }> = [
      { region: 'cn', group: '国内直连' },
      { region: 'global', group: '国际与聚合' },
      { region: 'local', group: '本地免 Key' },
    ];
    const out: SelectMenuOption[] = [];
    for (const { region, group } of regionOrder) {
      const items = THIRD_PARTY_PRESETS.filter((p) => p.region === region).sort((a, b) =>
        a.presetKey.localeCompare(b.presetKey),
      );
      for (const p of items) {
        out.push({
          value: p.presetKey,
          label: p.presetKey,
          sublabel: p.name,
          group,
        });
      }
    }
    return out;
  }, []);

  const defaultModelRowId = fallbackChain[0]?.modelRowId ?? null;

  const modelsByProvider = useMemo(() => {
    const map = new Map<string, LlmModelView[]>();
    for (const m of llmModels) {
      const list = map.get(m.providerId) ?? [];
      list.push(m);
      map.set(m.providerId, list);
    }
    return map;
  }, [llmModels]);

  const activeAsrProvider: AsrProviderView | null = useMemo(() => {
    if (asrSettings.activeAsrProviderId) {
      const found = asrProviders.find((p) => p.id === asrSettings.activeAsrProviderId);
      if (found) return found;
    }
    return asrProviders.find((p) => p.isEnabled) ?? null;
  }, [asrProviders, asrSettings.activeAsrProviderId]);

  const resetAddCard = () => {
    setCustomId('');
    setCustomName('');
    setCustomBaseUrl('');
    setDraftApiKey('');
    setDraftKeyVisible(false);
    setDraftModels([]);
    setDraftFetchedModels([]);
    setDraftAddModelOpen(false);
    setDraftNewModelId('');
    setDraftAdvancedOpen(false);
    setDraftBaseUrlOverride('');
    setDraftTimeoutSec('45');
    setDraftHeaders([]);
    setDraftAllowLanHttp(false);
    setConfirmOverwriteId(null);
  };

  const buildHeadersRecord = (rows: HeaderRow[]): Record<string, string> | undefined => {
    const out: Record<string, string> = {};
    for (const r of rows) {
      const k = r.key.trim();
      const v = r.value.trim();
      if (k && v) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const handleFetchDraftModels = async () => {
    if (!window.meetmind) return;
    const protocol = addMode === 'preset' ? (selectedPreset?.protocol ?? 'openai_compatible') : customProtocol;
    const baseUrl =
      addMode === 'preset'
        ? draftBaseUrlOverride.trim() || selectedPreset?.baseUrl || ''
        : customBaseUrl.trim();
    if (!baseUrl) {
      pushToast('请先填写 API 地址', 'warn');
      return;
    }
    setDraftBusy('fetch');
    try {
      const res = await window.meetmind.fetchProviderModels({
        draft: {
          protocol,
          baseUrl,
          apiKey: draftApiKey.trim() || undefined,
          customHeaders: buildHeadersRecord(draftHeaders),
          isLocal: addMode === 'preset' ? selectedPreset?.region === 'local' : false,
          allowInsecureLanHttp: draftAllowLanHttp,
        },
      });
      if (res.ok && res.models.length > 0) {
        setDraftFetchedModels(res.models);
        const providerLabel =
          addMode === 'preset'
            ? selectedPreset?.name || presetKey
            : customName.trim() || customId.trim() || '自定义 API';
        setPickerState({ mode: 'draft', providerName: providerLabel });
        pushToast(`已获取 ${res.models.length} 个可用模型`, 'ok');
      } else {
        pushToast(res.error || '未返回可用模型列表，请手动添加', 'warn');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '拉取模型失败', 'danger');
    } finally {
      setDraftBusy(null);
    }
  };

  const handleSaveDraftProvider = async () => {
    if (!window.meetmind || draftBusy) return;
    const isPreset = addMode === 'preset';
    const providerId = isPreset ? presetKey : customId.trim();
    const displayName = isPreset ? (selectedPreset?.name ?? presetKey) : customName.trim() || providerId;
    const protocol = isPreset ? (selectedPreset?.protocol ?? 'openai_compatible') : customProtocol;
    const baseUrl = isPreset
      ? draftBaseUrlOverride.trim() || selectedPreset?.baseUrl || ''
      : customBaseUrl.trim();
    const isLocal = isPreset && selectedPreset?.region === 'local';

    if (!providerId) {
      pushToast('请填写 Provider ID', 'warn');
      return;
    }
    if (!baseUrl) {
      pushToast('请填写 API 地址', 'warn');
      return;
    }
    if (!isValidHttpUrl(baseUrl)) {
      pushToast('API 地址格式无效，需以 http:// 或 https:// 开头', 'warn');
      return;
    }
    if (!isLocal && !draftApiKey.trim()) {
      pushToast('请填写 API 密钥', 'warn');
      return;
    }

    const exists = llmProviders.some((p) => p.id === providerId);
    if (exists && confirmOverwriteId !== providerId) {
      setConfirmOverwriteId(providerId);
      pushToast(`已存在同名提供商「${providerId}」，再次点击保存将覆盖配置（推荐在上方列表中直接编辑）`, 'warn');
      return;
    }

    const showLanToggle =
      protocol === 'openai_compatible' && (isPreset ? isLocal : true);

    const chosenModels =
      draftModels.length > 0
        ? draftModels
        : draftFetchedModels.length > 0
          ? [draftFetchedModels[0].modelId]
          : isPreset
            ? (selectedPreset?.suggestedModels.map((m) => m.modelId).filter(Boolean) ?? [])
            : [];
    const defaultModel = chosenModels[0] ?? null;
    const timeoutMs = Math.max(5, Math.min(300, Number(draftTimeoutSec) || 45)) * 1000;

    setDraftBusy('save');
    try {
      const saved = await window.meetmind.upsertLlmProvider({
        id: providerId,
        name: displayName,
        presetKey: isPreset ? presetKey : 'custom',
        protocol,
        baseUrl,
        defaultModel,
        isLocal,
        apiKey: isLocal ? undefined : draftApiKey.trim(),
        customHeaders: buildHeadersRecord(draftHeaders),
        apiKeyRequired: !isLocal,
        allowInsecureLanHttp: showLanToggle ? draftAllowLanHttp : false,
        ttfbTimeoutMs: timeoutMs,
        isEnabled: true,
      });

      if (chosenModels.length > 0) {
        const discoveredById = new Map(draftFetchedModels.map((m) => [m.modelId, m]));
        await window.meetmind.batchUpsertLlmModels(
          saved.id,
          chosenModels.map((modelId) => {
            const sug = selectedPreset?.suggestedModels.find((s) => s.modelId === modelId);
            const disc = discoveredById.get(modelId);
            return {
              modelId,
              displayName: sug?.displayName || disc?.displayName || modelId,
              contextWindow: sug?.contextWindow ?? disc?.contextWindow ?? 65_536,
              maxOutputTokens: sug?.maxOutputTokens ?? 4_096,
              supportsVision: sug?.supportsVision ?? disc?.supportsVision ?? false,
              isReasoning: sug?.isReasoning ?? false,
              isEnabled: true,
            };
          }),
        );
      }

      await refreshAiAndAsr();
      resetAddCard();
      setAddCardOpen(false);
      const autoLinksAsr = isPreset && ['siliconflow', 'groq', 'openai'].includes(presetKey);
      const hasEnabledAsr = asrProviders.some((p) => p.isEnabled);
      if (!autoLinksAsr && !hasEnabledAsr) {
        pushToast(
          `已保存 ${saved.name}（纪要模型已就绪）；语音转写请在下方「辅助模型」配置 ASR 服务`,
          'ok',
        );
      } else {
        pushToast(`已保存提供商 ${saved.name}`, 'ok');
      }
    } catch (err) {
      pushToast(err instanceof Error ? `保存失败：${err.message}` : '保存失败', 'danger');
    } finally {
      setDraftBusy(null);
    }
  };

  const handleUpdateProviderKey = async (provider: LlmProviderView) => {
    if (!window.meetmind || !editApiKey.trim()) return;
    setEditBusy(`key-${provider.id}`);
    try {
      await window.meetmind.upsertLlmProvider({
        id: provider.id,
        name: provider.name,
        presetKey: provider.presetKey,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        defaultModel: provider.defaultModel,
        isLocal: provider.isLocal,
        apiKey: editApiKey.trim(),
        apiKeyRequired: provider.apiKeyRequired,
        allowInsecureLanHttp: provider.allowInsecureLanHttp,
        ttfbTimeoutMs: provider.ttfbTimeoutMs,
        isEnabled: provider.isEnabled,
      });
      setEditApiKey('');
      await refreshAiAndAsr();
      pushToast('密钥已更新', 'ok');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '更新失败', 'danger');
    } finally {
      setEditBusy(null);
    }
  };

  const handleTestProvider = async (provider: LlmProviderView) => {
    if (!window.meetmind) return;
    setEditBusy(`test-${provider.id}`);
    try {
      const res = await window.meetmind.testLlmConnection({
        providerId: provider.id,
        modelId: provider.defaultModel || undefined,
      });
      if (res.ok) {
        pushToast(`连接正常${res.latencyMs ? ` (${res.latencyMs}ms)` : ''}`, 'ok');
      } else {
        pushToast(res.errorMessage || '连接失败', 'danger');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '测试失败', 'danger');
    } finally {
      setEditBusy(null);
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    if (!window.meetmind) return;
    setEditBusy(`del-${providerId}`);
    try {
      await window.meetmind.deleteLlmProvider(providerId);
      setConfirmDeleteId(null);
      if (expandedProviderId === providerId) setExpandedProviderId(null);
      await refreshAiAndAsr();
      pushToast('已删除提供商', 'ok');
    } catch {
      pushToast('删除失败', 'danger');
    } finally {
      setEditBusy(null);
    }
  };

  const handleFetchExistingModels = async (provider: LlmProviderView) => {
    if (!window.meetmind) return;
    setEditBusy(`fetch-${provider.id}`);
    try {
      const res = await window.meetmind.fetchProviderModels({ providerId: provider.id });
      if (res.ok && res.models.length > 0) {
        setFetchedForProvider((prev) => ({
          ...prev,
          [provider.id]: res.models,
        }));
        setPickerState({
          mode: 'existing',
          providerId: provider.id,
          providerName: provider.name,
        });
        pushToast(`已获取 ${res.models.length} 个可用模型`, 'ok');
      } else {
        pushToast(res.error || '未获取到模型列表', 'warn');
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '拉取失败', 'danger');
    } finally {
      setEditBusy(null);
    }
  };

  const handleConfirmModelPicker = async (selectedIds: string[]) => {
    if (!pickerState) return;
    if (pickerState.mode === 'draft') {
      setDraftModels(selectedIds);
      setPickerState(null);
      return;
    }
    if (!window.meetmind) return;
    const provider = llmProviders.find((p) => p.id === pickerState.providerId);
    const existingModels = modelsByProvider.get(pickerState.providerId) ?? [];
    const existingById = new Map(existingModels.map((m) => [m.modelId, m]));
    const discoveredById = new Map(
      (fetchedForProvider[pickerState.providerId] ?? []).map((m) => [m.modelId, m]),
    );
    const preset = provider?.presetKey ? findProviderPreset(provider.presetKey) : undefined;
    const selectedSet = new Set(selectedIds);

    const toAdd = selectedIds.filter((id) => !existingById.has(id));
    const toRemove = existingModels.filter((m) => !selectedSet.has(m.modelId));

    setPickerSaving(true);
    try {
      if (toAdd.length > 0) {
        await window.meetmind.batchUpsertLlmModels(
          pickerState.providerId,
          toAdd.map((modelId) => {
            const sug = preset?.suggestedModels.find((s) => s.modelId === modelId);
            const disc = discoveredById.get(modelId);
            return {
              modelId,
              displayName: sug?.displayName || disc?.displayName || modelId,
              contextWindow: sug?.contextWindow ?? disc?.contextWindow ?? 65_536,
              maxOutputTokens: sug?.maxOutputTokens ?? 4_096,
              supportsVision: sug?.supportsVision ?? disc?.supportsVision ?? false,
              isReasoning: sug?.isReasoning ?? false,
              isEnabled: true,
            };
          }),
        );
      }
      for (const row of toRemove) {
        await window.meetmind.deleteLlmModel(row.id);
      }
      await refreshAiAndAsr();
      setPickerState(null);
      pushToast(`已更新模型列表（共 ${selectedIds.length} 个模型）`, 'ok');
    } catch (err) {
      pushToast(err instanceof Error ? `更新模型列表失败：${err.message}` : '更新模型列表失败', 'danger');
    } finally {
      setPickerSaving(false);
    }
  };

  const handleAddInlineModel = async (providerId: string, modelIdRaw: string) => {
    const modelId = modelIdRaw.trim();
    if (!modelId || !window.meetmind) return;
    try {
      await window.meetmind.upsertLlmModel({
        providerId,
        modelId,
        displayName: modelId,
        isEnabled: true,
      });
      setInlineModelDraft('');
      await refreshAiAndAsr();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '添加模型失败', 'danger');
    }
  };

  const handleSetDefaultModel = async (model: LlmModelView) => {
    if (!window.meetmind) return;
    const existingRest = fallbackChain
      .filter((entry) => entry.modelRowId !== model.id)
      .map((entry) => ({ modelRowId: entry.modelRowId, isEnabled: entry.isEnabled }));
    const seen = new Set<string>([model.id, ...existingRest.map((e) => e.modelRowId)]);
    const missingEnabled = llmModels
      .filter((m) => !seen.has(m.id) && m.isEnabled)
      .map((m) => ({ modelRowId: m.id, isEnabled: true }));
    try {
      await window.meetmind.saveFallbackChain({
        chainName: 'default',
        entries: [{ modelRowId: model.id, isEnabled: true }, ...existingRest, ...missingEnabled],
      });
      await refreshAiAndAsr();
      pushToast(`已设为默认模型：${model.displayName || model.modelId}`, 'ok');
    } catch {
      pushToast('设置默认模型失败', 'danger');
    }
  };

  const handleToggleModelFlag = async (
    model: LlmModelView,
    patch: { supportsVision?: boolean; isReasoning?: boolean },
  ) => {
    if (!window.meetmind) return;
    try {
      await window.meetmind.upsertLlmModel({
        id: model.id,
        providerId: model.providerId,
        modelId: model.modelId,
        displayName: model.displayName,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        paramProfile: model.paramProfile,
        supportsVision: patch.supportsVision ?? model.supportsVision,
        isReasoning: patch.isReasoning ?? model.isReasoning,
        isEnabled: model.isEnabled,
      });
      await refreshAiAndAsr();
    } catch {
      pushToast('更新模型选项失败', 'danger');
    }
  };

  const handleDeleteModel = async (modelRowId: string) => {
    if (!window.meetmind) return;
    try {
      await window.meetmind.deleteLlmModel(modelRowId);
      await refreshAiAndAsr();
    } catch {
      pushToast('删除模型失败', 'danger');
    }
  };

  const handleSaveCustomAsr = async () => {
    if (!window.meetmind || !asrBaseUrl.trim() || !asrModelId.trim()) {
      pushToast('请填写转写接口地址与模型名', 'warn');
      return;
    }
    if (!isValidHttpUrl(asrBaseUrl.trim())) {
      pushToast('转写接口地址格式无效，需以 http:// 或 https:// 开头', 'warn');
      return;
    }
    const preset = asrPresetKey !== 'custom' ? findAsrProviderPreset(asrPresetKey) : undefined;
    setAsrBusy(true);
    try {
      const saved = await window.meetmind.upsertAsrProvider({
        name: asrName.trim() || preset?.name || asrModelId.trim(),
        presetKey: asrPresetKey,
        baseUrl: asrBaseUrl.trim(),
        modelId: asrModelId.trim(),
        apiKey: asrApiKey.trim() || undefined,
        capabilities: preset
          ? { ...preset.capabilities }
          : {
              supportsVerboseTimestamps: false,
              maxChunkSec: 24,
              preferredFormat: 'mp3_48k_16k_mono',
              maxUploadBytes: 24 * 1024 * 1024,
            },
        isEnabled: true,
      });
      await updateAsrSettings({ mode: 'cloud_openai_compat', activeAsrProviderId: saved.id });
      await refreshAiAndAsr();
      setAsrName('');
      setAsrApiKey('');
      setCustomAsrOpen(false);
      pushToast('云端转写接口已保存', 'ok');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '保存转写接口失败', 'danger');
    } finally {
      setAsrBusy(false);
    }
  };

  const asrOptions: SelectMenuOption[] = useMemo(() => {
    const opts: SelectMenuOption[] = asrProviders.map((p) => {
      const linked = p.linkedLlmProviderId
        ? llmProviders.find((lp) => lp.id === p.linkedLlmProviderId)
        : null;
      return {
        value: p.id,
        label: p.name,
        sublabel: linked ? `自动复用 · ${linked.name}` : p.modelId,
      };
    });
    if (opts.length === 0) {
      opts.push({
        value: '__none__',
        label: '配置硅基流动 / Groq / OpenAI 后自动关联',
        disabled: true,
      });
    }
    return opts;
  }, [asrProviders, llmProviders]);

  const orderedLocalModels: LocalModelStatusView[] = useMemo(() => {
    const byId = new Map(localModels.map((item) => [item.pack.id, item]));
    return LOCAL_MODEL_ORDER.map((id) => {
      const found = byId.get(id);
      if (found) return found;
      const pack = LOCAL_MODEL_PACKS.find((p) => p.id === id)!;
      return {
        pack,
        status: 'not_installed' as const,
        installedBytes: null,
        verifiedSha256: false,
        errorMessage: null,
      };
    });
  }, [localModels]);

  const senseVoiceInstalled =
    orderedLocalModels.find((m) => m.pack.id === 'sensevoice_small_int8')?.status === 'installed';
  const camppInstalled =
    orderedLocalModels.find((m) => m.pack.id === 'campp_speaker_sv')?.status === 'installed';
  const isLocalMode = asrSettings.mode === 'local_sherpa';

  const handleDownloadModel = async (modelId: LocalModelPack['id']) => {
    if (!window.meetmind?.downloadAsrModel) return;
    try {
      const res = await window.meetmind.downloadAsrModel(modelId, asrSettings.preferredMirror);
      if (res.started) {
        pushToast('已开始下载离线模型', 'ok');
        void refreshLocalModels();
      }
    } catch (err) {
      pushToast(err instanceof Error ? `启动下载失败：${err.message}` : '启动下载失败', 'danger');
    }
  };

  const handleCancelDownload = async (modelId: LocalModelPack['id']) => {
    if (!window.meetmind?.cancelAsrModelDownload) return;
    try {
      await window.meetmind.cancelAsrModelDownload(modelId);
      clearDownloadProgress(modelId);
      void refreshLocalModels();
    } catch {
      pushToast('取消下载失败', 'danger');
    }
  };

  const handleDeleteModelPack = async (modelId: LocalModelPack['id']) => {
    if (!window.meetmind?.deleteAsrModel) return;
    try {
      const res = await window.meetmind.deleteAsrModel(modelId);
      if (res.deleted) {
        clearDownloadProgress(modelId);
        pushToast('已删除本地模型文件', 'ok');
        await refreshLocalModels();
        refreshStatus();
      }
    } catch {
      pushToast('删除模型失败', 'danger');
    }
  };

  const handleOpenModelsDir = async () => {
    if (!window.meetmind?.openAsrModelsDir) return;
    try {
      await window.meetmind.openAsrModelsDir();
    } catch {
      pushToast('无法打开模型目录', 'warn');
    }
  };

  const toggleDraftModel = (modelId: string) => {
    setDraftModels((prev) =>
      prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId],
    );
  };

  const pickerModels: DiscoveredModel[] = useMemo(() => {
    if (!pickerState) return [];
    const byId = new Map<string, DiscoveredModel>();
    if (pickerState.mode === 'draft') {
      for (const m of draftFetchedModels) byId.set(m.modelId, m);
      for (const id of draftModels) {
        if (!byId.has(id)) byId.set(id, { modelId: id, displayName: id });
      }
    } else {
      for (const m of fetchedForProvider[pickerState.providerId] ?? []) {
        byId.set(m.modelId, m);
      }
      for (const m of modelsByProvider.get(pickerState.providerId) ?? []) {
        if (!byId.has(m.modelId)) {
          byId.set(m.modelId, {
            modelId: m.modelId,
            displayName: m.displayName || m.modelId,
            contextWindow: m.contextWindow,
            supportsVision: m.supportsVision,
          });
        }
      }
    }
    return Array.from(byId.values());
  }, [pickerState, draftFetchedModels, draftModels, fetchedForProvider, modelsByProvider]);

  const pickerInitialSelectedIds: string[] = useMemo(() => {
    if (!pickerState) return [];
    if (pickerState.mode === 'draft') return draftModels;
    return (modelsByProvider.get(pickerState.providerId) ?? []).map((m) => m.modelId);
  }, [pickerState, draftModels, modelsByProvider]);

  return (
    <div>
      <div className="flat-section">
        <div className="models-section-head">
          <div className="models-section-title">模型</div>
          <div className="models-section-desc">填入各提供商的 API 密钥即可使用其模型。</div>
        </div>

        {llmProviders.length > 0 && (
          <div className="provider-card-list">
            {llmProviders.map((provider) => {
              const expanded = expandedProviderId === provider.id;
              const pModels = modelsByProvider.get(provider.id) ?? [];
              const missingKey =
                !provider.hasApiKey && !provider.isLocal && provider.apiKeyRequired;
              const dotTone =
                provider.keyStatus === 'key_unreadable' || missingKey
                  ? 'mm-dot-danger'
                  : 'mm-dot-ok';
              const statusTone =
                provider.keyStatus === 'key_unreadable' || missingKey ? 'is-danger' : 'is-ok';
              const statusLabel =
                provider.keyStatus === 'key_unreadable'
                  ? '密钥需重新输入'
                  : missingKey
                    ? '未配置 API 密钥'
                    : pModels.length > 0
                      ? `已配置 · ${pModels.length} 个模型`
                      : '已配置';
              const fetchedList = fetchedForProvider[provider.id] ?? [];

              return (
                <div
                  key={provider.id}
                  className={`provider-card ${expanded ? 'is-expanded' : ''}`}
                >
                  <div className="provider-card-row">
                    <div className="provider-row-left">
                      <span className="provider-name truncate">{provider.name}</span>
                      <span className={`provider-status-inline ${statusTone}`}>
                        <span className={`mm-dot ${dotTone}`} />
                        <span>{statusLabel}</span>
                      </span>
                    </div>
                    <div className="flat-row-actions">
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => {
                          const nextOpen = !expanded;
                          setExpandedProviderId(nextOpen ? provider.id : null);
                          if (nextOpen) setAddCardOpen(false);
                          setEditApiKey('');
                          setEditKeyVisible(false);
                          setInlineModelDraft('');
                          setExpandedModelOptionId(null);
                          setConfirmDeleteId(null);
                        }}
                      >
                        {expanded ? '收起' : '编辑'}
                      </Button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="provider-card-expand">
                      {!provider.isLocal && (
                        <div className="mm-input-group">
                          <input
                            type={editKeyVisible ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            className="mm-input mm-input-sm"
                            placeholder={
                              provider.apiKeyMasked
                                ? `已保存 ${provider.apiKeyMasked}（输入新密钥可覆盖）`
                                : '输入 API 密钥'
                            }
                            value={editApiKey}
                            onChange={(e) => setEditApiKey(e.target.value)}
                          />
                          <Button
                            variant="secondary"
                            size="sm"
                            iconOnly
                            aria-label="显示或隐藏密钥"
                            onClick={() => setEditKeyVisible((v) => !v)}
                          >
                            {editKeyVisible ? <EyeOff size={13} /> : <Eye size={13} />}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={!editApiKey.trim() || editBusy !== null}
                            onClick={() => void handleUpdateProviderKey(provider)}
                          >
                            保存密钥
                          </Button>
                        </div>
                      )}

                      <div className="row-between">
                        <span className="small muted">
                          已启用模型{pModels.length > 0 ? ` (${pModels.length})` : ''}
                        </span>
                        <div className="btn-row">
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={editBusy !== null}
                            onClick={() => void handleTestProvider(provider)}
                          >
                            测试连接
                          </Button>
                          {fetchedList.length > 0 && (
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={editBusy !== null}
                              onClick={() =>
                                setPickerState({
                                  mode: 'existing',
                                  providerId: provider.id,
                                  providerName: provider.name,
                                })
                              }
                            >
                              选择模型 ({fetchedList.length})
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={editBusy !== null}
                            onClick={() => void handleFetchExistingModels(provider)}
                          >
                            {editBusy === `fetch-${provider.id}` && (
                              <Loader2 size={11} className="spin" />
                            )}
                            获取可用模型
                          </Button>
                        </div>
                      </div>

                      <div className="provider-models-scroll">
                        {pModels.map((m) => {
                          const isDefault = m.id === defaultModelRowId;
                          const optOpen = expandedModelOptionId === m.id;
                          return (
                            <div key={m.id}>
                              <div className="model-flat-row">
                                <span className="model-flat-name truncate">
                                  <span className="truncate">{m.displayName || m.modelId}</span>
                                  {isDefault && (
                                    <span className="mm-badge mm-badge-neutral">默认</span>
                                  )}
                                </span>
                                <div className="btn-row">
                                  {!isDefault && (
                                    <button
                                      type="button"
                                      className="mm-btn-link"
                                      onClick={() => void handleSetDefaultModel(m)}
                                    >
                                      设为默认
                                    </button>
                                  )}
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onClick={() =>
                                      setExpandedModelOptionId(optOpen ? null : m.id)
                                    }
                                  >
                                    选项
                                  </Button>
                                  <button
                                    type="button"
                                    className="sidebar-icon-btn"
                                    aria-label="删除模型"
                                    onClick={() => void handleDeleteModel(m.id)}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </div>
                              </div>
                              {optOpen && (
                                <div
                                  className="row-inline"
                                  style={{ gap: 16, padding: '2px 0 8px' }}
                                >
                                  <label className="mm-checkbox small">
                                    <input
                                      type="checkbox"
                                      checked={m.supportsVision}
                                      onChange={(e) =>
                                        void handleToggleModelFlag(m, {
                                          supportsVision: e.target.checked,
                                        })
                                      }
                                    />
                                    <span>支持视觉关键帧</span>
                                  </label>
                                  <label className="mm-checkbox small">
                                    <input
                                      type="checkbox"
                                      checked={m.isReasoning}
                                      onChange={(e) =>
                                        void handleToggleModelFlag(m, {
                                          isReasoning: e.target.checked,
                                        })
                                      }
                                    />
                                    <span>推理模型</span>
                                  </label>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>



                      <div className="mm-input-group">
                        <input
                          type="text"
                          className="mm-input mm-input-sm"
                          placeholder="输入模型 ID 添加…"
                          value={inlineModelDraft}
                          onChange={(e) => setInlineModelDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              void handleAddInlineModel(provider.id, inlineModelDraft);
                            }
                          }}
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!inlineModelDraft.trim()}
                          onClick={() => void handleAddInlineModel(provider.id, inlineModelDraft)}
                        >
                          <Plus size={12} />
                          添加模型
                        </Button>
                      </div>

                      <div className="provider-expand-footer">
                        {confirmDeleteId === provider.id ? (
                          <div className="btn-row">
                            <Button
                              variant="secondary"
                              size="xs"
                              disabled={editBusy !== null}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              variant="danger"
                              size="xs"
                              disabled={editBusy !== null}
                              onClick={() => void handleDeleteProvider(provider.id)}
                            >
                              确认删除提供商
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="danger-text"
                            onClick={() => setConfirmDeleteId(provider.id)}
                          >
                            <Trash2 size={12} />
                            删除提供商
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Dashed Add Trigger (collapsed by default) / Soft-Gray Inline Add Card */}
        {!addCardOpen ? (
          <button
            type="button"
            className="dsh-add-trigger"
            onClick={() => {
              setExpandedProviderId(null);
              setConfirmDeleteId(null);
              setAddCardOpen(true);
            }}
          >
            <Plus size={15} />
            <span>添加模型提供商</span>
          </button>
        ) : (
          <div className="dsh-add-card">
          <SegmentedControl<AddCardMode>
            ariaLabel="添加方式"
            value={addMode}
            onChange={(m) => {
              setAddMode(m);
              setDraftFetchedModels([]);
              setDraftModels([]);
              setDraftApiKey('');
              setDraftAllowLanHttp(false);
              setDraftHeaders([]);
              setConfirmOverwriteId(null);
            }}
            options={[
              { value: 'preset', label: '第三方模型提供商' },
              { value: 'custom', label: '自定义模型 API' },
            ]}
          />

          <p className="dsh-add-caption">
            {addMode === 'preset'
              ? '从内置目录中选择 DeepSeek、硅基流动、OpenAI、Anthropic 等提供商，填入其 API 密钥即可使用。'
              : '连接中转站、自部署服务或其他兼容 OpenAI / Anthropic / Gemini 协议的接口，需填写 API 地址、协议和模型。'}
          </p>

          {addMode === 'preset' ? (
            <>
              <div className="mm-field">
                <label className="mm-field-label">提供商</label>
                <SelectMenu
                  value={presetKey}
                  options={presetOptions}
                  fullWidth
                  searchable
                  searchPlaceholder="搜索提供商（如 openrouter、deepseek、智谱）"
                  compactSublabel
                  ariaLabel="选择提供商"
                  onChange={(nextKey) => {
                    setPresetKey(nextKey);
                    setDraftFetchedModels([]);
                    setDraftModels([]);
                    setDraftBaseUrlOverride('');
                    setDraftApiKey('');
                    setDraftAllowLanHttp(false);
                    setDraftHeaders([]);
                    setConfirmOverwriteId(null);
                  }}
                />
              </div>

              <div className="mm-field">
                <label className="mm-field-label">API 密钥</label>
                {selectedPreset?.region === 'local' ? (
                  <div className="mm-field-hint">本地运行服务，无需填写 API 密钥</div>
                ) : (
                  <div className="mm-input-group">
                    <input
                      type={draftKeyVisible ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      className="mm-input"
                      placeholder={`输入 ${selectedPreset?.authFieldLabel || 'API 密钥'}`}
                      value={draftApiKey}
                      onChange={(e) => setDraftApiKey(e.target.value)}
                    />
                    <Button
                      variant="secondary"
                      iconOnly
                      aria-label={draftKeyVisible ? '隐藏密钥' : '显示密钥'}
                      onClick={() => setDraftKeyVisible((v) => !v)}
                    >
                      {draftKeyVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                    </Button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="dsh-grid-2">
                <div className="mm-field">
                  <label className="mm-field-label">Provider ID</label>
                  <input
                    type="text"
                    className="mm-input"
                    placeholder="acme-gateway"
                    value={customId}
                    onChange={(e) => setCustomId(e.target.value)}
                  />
                </div>
                <div className="mm-field">
                  <label className="mm-field-label">显示名称</label>
                  <input
                    type="text"
                    className="mm-input"
                    placeholder="显示名称"
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                  />
                </div>
              </div>

              <div className="dsh-grid-2">
                <div className="mm-field">
                  <label className="mm-field-label">API 协议</label>
                  <SelectMenu
                    value={customProtocol}
                    options={PROTOCOL_OPTIONS}
                    fullWidth
                    ariaLabel="API 协议"
                    onChange={setCustomProtocol}
                  />
                </div>
                <div className="mm-field">
                  <label className="mm-field-label">API 地址</label>
                  <input
                    type="text"
                    className="mm-input"
                    placeholder="https://gateway.example/v1"
                    value={customBaseUrl}
                    onChange={(e) => setCustomBaseUrl(e.target.value)}
                  />
                </div>
              </div>

              <div className="mm-field">
                <label className="mm-field-label">API 密钥</label>
                <div className="mm-input-group">
                  <input
                    type={draftKeyVisible ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    className="mm-input"
                    placeholder="输入 API 密钥"
                    value={draftApiKey}
                    onChange={(e) => setDraftApiKey(e.target.value)}
                  />
                  <Button
                    variant="secondary"
                    iconOnly
                    aria-label={draftKeyVisible ? '隐藏密钥' : '显示密钥'}
                    onClick={() => setDraftKeyVisible((v) => !v)}
                  >
                    {draftKeyVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                  </Button>
                </div>
              </div>
            </>
          )}

          <div className="mm-field">
            <div className="dsh-model-head">
              <button
                type="button"
                className="dsh-model-toggle"
                aria-expanded={draftModelsOpen}
                onClick={() => setDraftModelsOpen((v) => !v)}
              >
                <span>模型</span>
                {draftModelsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {draftModels.length > 0 && (
                  <span className="small muted">({draftModels.length})</span>
                )}
              </button>
              <div className="btn-row">
                {draftFetchedModels.length > 0 && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={draftBusy !== null}
                    onClick={() => {
                      const providerLabel =
                        addMode === 'preset'
                          ? selectedPreset?.name || presetKey
                          : customName.trim() || customId.trim() || '自定义 API';
                      setPickerState({ mode: 'draft', providerName: providerLabel });
                    }}
                  >
                    选择模型 ({draftFetchedModels.length})
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={draftBusy !== null}
                  onClick={() => {
                    setDraftModelsOpen(true);
                    void handleFetchDraftModels();
                  }}
                >
                  {draftBusy === 'fetch' && <Loader2 size={11} className="spin" />}
                  获取可用模型
                </Button>
              </div>
            </div>

            {draftModelsOpen && (
              <>
                <div className="dsh-model-dropzone">
                  {draftModels.length === 0 ? (
                    <span>
                      {draftFetchedModels.length > 0
                        ? `已拉取 ${draftFetchedModels.length} 个可用模型，点击「选择模型」勾选需要启用的模型`
                        : addMode === 'preset'
                          ? '正在使用内置目录的推荐模型；挑选或添加模型后，只提供列表中的模型'
                          : '点击「获取可用模型」或手动添加模型 ID'}
                    </span>
                  ) : (
                    <>
                      {draftModels.map((id) => (
                        <span key={id} className="dsh-model-chip is-selected">
                          <span>{id}</span>
                          <button
                            type="button"
                            className="dsh-model-chip-btn"
                            aria-label={`移除 ${id}`}
                            onClick={() => toggleDraftModel(id)}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                      {draftModels.length > 3 && (
                        <button
                          type="button"
                          className="mm-btn-link"
                          onClick={() => setDraftModels([])}
                        >
                          清空
                        </button>
                      )}
                    </>
                  )}
                </div>

                {draftAddModelOpen ? (
                  <div className="mm-input-group">
                    <input
                      type="text"
                      className="mm-input mm-input-sm"
                      placeholder="输入模型 ID（如 gpt-4.1-mini）"
                      autoFocus
                      value={draftNewModelId}
                      onChange={(e) => setDraftNewModelId(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && draftNewModelId.trim()) {
                          const next = draftNewModelId.trim();
                          if (!draftModels.includes(next)) {
                            setDraftModels((prev) => [...prev, next]);
                          }
                          setDraftNewModelId('');
                          setDraftAddModelOpen(false);
                        }
                      }}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!draftNewModelId.trim()}
                      onClick={() => {
                        const next = draftNewModelId.trim();
                        if (next && !draftModels.includes(next)) {
                          setDraftModels((prev) => [...prev, next]);
                        }
                        setDraftNewModelId('');
                        setDraftAddModelOpen(false);
                      }}
                    >
                      添加
                    </Button>
                  </div>
                ) : (
                  <div>
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => setDraftAddModelOpen(true)}
                    >
                      <Plus size={12} />
                      添加模型
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>

          <button
            type="button"
            className="dsh-advanced-toggle"
            onClick={() => setDraftAdvancedOpen((v) => !v)}
          >
            {draftAdvancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>高级设置</span>
          </button>

          {draftAdvancedOpen && (
            <div className="dsh-advanced-body">
              {addMode === 'preset' && (
                <div className="mm-field">
                  <label className="mm-field-label">覆盖 API 地址（可选）</label>
                  <input
                    type="text"
                    className="mm-input mm-input-sm"
                    placeholder={selectedPreset?.baseUrl || 'https://...'}
                    value={draftBaseUrlOverride}
                    onChange={(e) => setDraftBaseUrlOverride(e.target.value)}
                  />
                </div>
              )}

              <div className="dsh-grid-2">
                <div className="mm-field">
                  <label className="mm-field-label">首字超时（秒）</label>
                  <input
                    type="number"
                    className="mm-input mm-input-sm"
                    min={5}
                    max={300}
                    value={draftTimeoutSec}
                    onChange={(e) => setDraftTimeoutSec(e.target.value)}
                  />
                </div>
                {(addMode === 'preset'
                  ? selectedPreset?.region === 'local' && selectedPreset?.protocol === 'openai_compatible'
                  : customProtocol === 'openai_compatible') && (
                  <div className="mm-field" style={{ justifyContent: 'flex-end' }}>
                    <label className="mm-checkbox small">
                      <input
                        type="checkbox"
                        checked={draftAllowLanHttp}
                        onChange={(e) => setDraftAllowLanHttp(e.target.checked)}
                      />
                      <span>允许局域网 HTTP</span>
                    </label>
                  </div>
                )}
              </div>

              <div className="mm-field">
                <div className="row-between">
                  <label className="mm-field-label">自定义请求头</label>
                  <button
                    type="button"
                    className="mm-btn-link"
                    onClick={() =>
                      setDraftHeaders((prev) => [
                        ...prev,
                        { id: `hdr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, key: '', value: '' },
                      ])
                    }
                  >
                    + 添加请求头
                  </button>
                </div>
                {draftHeaders.length > 0 && (
                  <div className="headers-editor">
                    {draftHeaders.map((row) => (
                      <div key={row.id} className="header-kv-row">
                        <input
                          type="text"
                          className="mm-input mm-input-sm"
                          placeholder="Header 名称"
                          value={row.key}
                          onChange={(e) =>
                            setDraftHeaders((prev) =>
                              prev.map((item) =>
                                item.id === row.id ? { ...item, key: e.target.value } : item,
                              ),
                            )
                          }
                        />
                        <input
                          type="text"
                          className="mm-input mm-input-sm"
                          placeholder="值"
                          value={row.value}
                          onChange={(e) =>
                            setDraftHeaders((prev) =>
                              prev.map((item) =>
                                item.id === row.id ? { ...item, value: e.target.value } : item,
                              ),
                            )
                          }
                        />
                        <button
                          type="button"
                          className="sidebar-icon-btn"
                          aria-label="移除请求头"
                          onClick={() =>
                            setDraftHeaders((prev) => prev.filter((item) => item.id !== row.id))
                          }
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="dsh-card-footer">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                resetAddCard();
                setAddCardOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={draftBusy !== null}
              onClick={() => void handleSaveDraftProvider()}
            >
              {draftBusy === 'save' && <Loader2 size={12} className="spin" />}
              {confirmOverwriteId === (addMode === 'preset' ? presetKey : customId.trim())
                ? '确认覆盖'
                : addMode === 'preset'
                  ? '保存'
                  : '创建提供商'}
            </Button>
          </div>
        </div>
        )}

        <div className="flat-row models-failover-row">
          <div className="flat-row-main">
            <div className="flat-row-title">允许自动故障切换</div>
            <div className="flat-row-desc">
              默认关闭：首选模型失败时暂停并提示原因，避免跨提供商静默扣费；开启后才按回退链顺序自动切换。
            </div>
          </div>
          <Switch
            checked={Boolean(appSettings.allowAutoFailover)}
            ariaLabel="允许自动故障切换"
            onChange={(checked) =>
              void updateAppSettings(
                { allowAutoFailover: checked },
                checked ? '已开启自动故障切换' : '已关闭自动故障切换（失败时将暂停提示）',
              )
            }
          />
        </div>
      </div>

      {/* Flat Auxiliary Models Section (Local SenseVoice + CAM++ OR Cloud ASR) */}
      <div className="flat-section">
        <div className="flat-section-title">辅助模型</div>

        <div className="flat-row is-col">
          <div className="row-between">
            <div className="flat-row-main">
              <div className="flat-row-title">
                <span>语音转写 (ASR)</span>
                {isLocalMode ? (
                  senseVoiceInstalled && status?.readiness?.asrReady ? (
                    <span className="row-inline small ok-text" style={{ fontWeight: 400 }}>
                      <span className="mm-dot mm-dot-ok" />
                      已就绪 · SenseVoice{camppInstalled ? ' + CAM++' : ''}
                    </span>
                  ) : (
                    <span
                      className="row-inline small"
                      style={{ color: 'var(--warn-text)', fontWeight: 400 }}
                    >
                      <span className="mm-dot mm-dot-warn" />
                      {senseVoiceInstalled ? '本地引擎未就绪' : '需下载 SenseVoice 模型'}
                    </span>
                  )
                ) : activeAsrProvider ? (
                  <span className="row-inline small ok-text" style={{ fontWeight: 400 }}>
                    <span className="mm-dot mm-dot-ok" />
                    {activeAsrProvider.linkedLlmProviderId ? '已自动复用' : '已就绪'}
                  </span>
                ) : (
                  <span
                    className="row-inline small"
                    style={{ color: 'var(--warn-text)', fontWeight: 400 }}
                  >
                    <span className="mm-dot mm-dot-warn" />
                    未配置 · 仅配置纪要模型无法转写录音
                  </span>
                )}
              </div>
              <div className="flat-row-desc">
                {isLocalMode
                  ? '完全在本地离线运行 SenseVoice + CAM++，录音音频不会上传至任何服务器'
                  : '配置硅基流动、Groq 或 OpenAI 后自动关联转写，也可自定义兼容接口'}
              </div>
            </div>
            <div className="flat-row-actions">
              <SegmentedControl<AsrEngineMode>
                ariaLabel="语音转写模式"
                value={asrSettings.mode}
                options={[
                  { value: 'local_sherpa', label: '本地离线' },
                  { value: 'cloud_openai_compat', label: '云端 API' },
                ]}
                onChange={(mode) => {
                  void updateAsrSettings(
                    { mode },
                    mode === 'local_sherpa'
                      ? '已切换为本地离线转写 (SenseVoice)'
                      : '已切换为云端转写',
                  );
                }}
              />
            </div>
          </div>

          {isLocalMode ? (
            <>
              <div className="local-model-list">
                {orderedLocalModels.map((item) => {
                  const meta = LOCAL_MODEL_META[item.pack.id] ?? {
                    title: item.pack.name,
                    badge: `~${item.pack.approximateSizeMb} MB`,
                    desc: '',
                  };
                  const live = downloadProgress[item.pack.id];
                  const isLiveActiveOrProblem =
                    live?.status === 'downloading' ||
                    live?.status === 'verifying' ||
                    live?.status === 'extracting' ||
                    live?.status === 'error' ||
                    live?.status === 'corrupted';
                  const effectiveStatus = isLiveActiveOrProblem ? live.status : item.status;
                  const isBusy =
                    effectiveStatus === 'downloading' ||
                    effectiveStatus === 'verifying' ||
                    effectiveStatus === 'extracting';
                  const isInstalled = effectiveStatus === 'installed';
                  const isProblem =
                    effectiveStatus === 'error' || effectiveStatus === 'corrupted';
                  const pct = live ? Math.max(0, Math.min(100, live.percent)) : 0;
                  const speedText = live ? formatBytesPerSec(live.speedBytesPerSec) : '';
                  const dotTone = isInstalled
                    ? 'mm-dot-ok'
                    : isProblem
                      ? 'mm-dot-danger'
                      : isBusy
                        ? 'mm-dot-processing'
                        : 'mm-dot-offline';

                  return (
                    <div key={item.pack.id} className="local-model-row">
                      <div className="local-model-row-top">
                        <div className="flat-row-main">
                          <div className="flat-row-title">
                            <span className={`mm-dot ${dotTone}`} />
                            <span>{meta.title}</span>
                            <span className="mm-badge mm-badge-neutral">{meta.badge}</span>
                          </div>
                          <div className="flat-row-desc">
                            {isProblem && (live?.errorMessage || item.errorMessage)
                              ? live?.errorMessage || item.errorMessage
                              : meta.desc}
                          </div>
                        </div>
                        <div className="flat-row-actions">
                          {isBusy ? (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => void handleCancelDownload(item.pack.id)}
                            >
                              取消
                            </Button>
                          ) : isInstalled ? (
                            <>
                              <span className="small ok-text">已安装</span>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="danger-text"
                                onClick={() => void handleDeleteModelPack(item.pack.id)}
                              >
                                删除
                              </Button>
                            </>
                          ) : (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => void handleDownloadModel(item.pack.id)}
                            >
                              {isProblem ? '重试下载' : '下载'}
                            </Button>
                          )}
                        </div>
                      </div>

                      {isBusy && (
                        <div className="local-model-progress-wrap">
                          <div className="local-model-progress-track">
                            <div
                              className="local-model-progress-fill"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="local-model-progress-meta">
                            <span>
                              {effectiveStatus === 'verifying'
                                ? '正在校验文件完整性…'
                                : effectiveStatus === 'extracting'
                                  ? '正在解压模型包…'
                                  : `下载中 ${pct}%`}
                            </span>
                            {speedText && <span>{speedText}</span>}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="row-between" style={{ paddingTop: 4 }}>
                <span className="small">启用说话人角色分离 (CAM++)</span>
                <Switch
                  size="sm"
                  checked={asrSettings.enableSpeakerDiarization}
                  ariaLabel="启用说话人角色分离"
                  onChange={(checked) =>
                    void updateAsrSettings({ enableSpeakerDiarization: checked })
                  }
                />
              </div>

              <div className="row-between">
                <button
                  type="button"
                  className="dsh-advanced-toggle"
                  onClick={() => setAsrAdvOpen((v) => !v)}
                >
                  {asrAdvOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>高级转写参数</span>
                </button>
                <Button variant="ghost" size="xs" onClick={() => void handleOpenModelsDir()}>
                  打开模型目录
                </Button>
              </div>

              {asrAdvOpen && (
                <div className="dsh-advanced-body">
                  <div className="row-between">
                    <span className="small">主识别语种</span>
                    <SelectMenu<AsrLanguage>
                      value={asrSettings.language}
                      options={[...ASR_LANGUAGE_OPTIONS]}
                      align="right"
                      width={200}
                      size="sm"
                      ariaLabel="选择主识别语种"
                      onChange={(language) =>
                        void updateAsrSettings({ language }, '主识别语种已更新')
                      }
                    />
                  </div>
                  <div className="row-between">
                    <span className="small">声纹区分灵敏度</span>
                    <SelectMenu<DiarizationSensitivity>
                      value={asrSettings.diarizationSensitivity}
                      options={[...DIARIZATION_SENSITIVITY_OPTIONS]}
                      align="right"
                      width={220}
                      size="sm"
                      ariaLabel="选择声纹区分灵敏度"
                      onChange={(diarizationSensitivity) =>
                        void updateAsrSettings(
                          { diarizationSensitivity },
                          '声纹区分灵敏度已更新',
                        )
                      }
                    />
                  </div>
                  <div className="row-between">
                    <div className="flat-row-main">
                      <span className="small">转写后自动 AI 校对逐字稿</span>
                      <div className="flat-row-desc">
                        使用当前纪要模型修正同音错字，保留原文可随时还原
                      </div>
                    </div>
                    <Switch
                      size="sm"
                      checked={asrSettings.autoProofreadTranscript}
                      ariaLabel="转写后自动 AI 校对逐字稿"
                      onChange={(checked) =>
                        void updateAsrSettings({ autoProofreadTranscript: checked })
                      }
                    />
                  </div>
                  <div className="mm-field">
                    <label className="mm-field-label">常用专有名词 / 热词（逗号或换行分隔）</label>
                    <textarea
                      className="mm-textarea"
                      rows={2}
                      placeholder="例如：知体还源、ST段抬高、医学复核、RPA"
                      value={glossaryDraft}
                      onChange={(e) => setGlossaryDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = parseGlossaryInput(glossaryDraft);
                        if (parsed.join('|') !== asrSettings.glossaryTerms.join('|')) {
                          void updateAsrSettings({ glossaryTerms: parsed }, '专有名词词表已保存');
                        }
                      }}
                    />
                  </div>
                  <div className="row-between">
                    <span className="small">模型下载源</span>
                    <SelectMenu<ModelDownloadMirror>
                      value={asrSettings.preferredMirror}
                      options={[...MIRROR_OPTIONS]}
                      align="right"
                      width={240}
                      size="sm"
                      ariaLabel="选择模型下载源"
                      onChange={(preferredMirror) =>
                        void updateAsrSettings({ preferredMirror }, '下载源已更新')
                      }
                    />
                  </div>
                  <div className="row-between">
                    <span className="small">CPU 推理线程数</span>
                    <SelectMenu
                      value={String(asrSettings.maxThreads)}
                      options={[...THREAD_OPTIONS]}
                      align="right"
                      width={180}
                      size="sm"
                      ariaLabel="选择 CPU 推理线程数"
                      onChange={(val) =>
                        void updateAsrSettings({ maxThreads: Number(val) || 4 })
                      }
                    />
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="row-between" style={{ paddingTop: 2 }}>
                <span className="small muted">当前转写服务</span>
                <SelectMenu
                  value={activeAsrProvider?.id ?? '__none__'}
                  options={asrOptions}
                  align="right"
                  width={240}
                  ariaLabel="选择语音转写服务"
                  onChange={(val) => {
                    if (val === '__none__') return;
                    void updateAsrSettings(
                      { mode: 'cloud_openai_compat', activeAsrProviderId: val },
                      '转写服务已切换',
                    );
                  }}
                  footerAction={{
                    label: '+ 自定义云端转写接口',
                    onClick: () => setCustomAsrOpen(true),
                  }}
                />
              </div>

              {customAsrOpen && (
                <div className="dsh-add-card" style={{ marginTop: 6 }}>
                  <div className="mm-field">
                    <label className="mm-field-label">快捷预设</label>
                    <SelectMenu
                      value={asrPresetKey}
                      options={ASR_PROVIDER_PRESETS.map((p) => ({
                        value: p.presetKey,
                        label: p.name,
                      }))}
                      fullWidth
                      size="sm"
                      ariaLabel="选择语音转写预设"
                      onChange={(nextKey) => {
                        setAsrPresetKey(nextKey);
                        const p = findAsrProviderPreset(nextKey);
                        if (p) {
                          setAsrName(p.presetKey === 'custom' ? '' : p.name);
                          setAsrBaseUrl(p.baseUrl);
                          setAsrModelId(p.defaultModelId);
                        }
                      }}
                    />
                  </div>
                  <div className="dsh-grid-2">
                    <div className="mm-field">
                      <label className="mm-field-label">名称</label>
                      <input
                        type="text"
                        className="mm-input mm-input-sm"
                        placeholder="例如 SiliconFlow ASR"
                        value={asrName}
                        onChange={(e) => setAsrName(e.target.value)}
                      />
                    </div>
                    <div className="mm-field">
                      <label className="mm-field-label">模型 ID</label>
                      <input
                        type="text"
                        className="mm-input mm-input-sm"
                        placeholder="FunAudioLLM/SenseVoiceSmall"
                        value={asrModelId}
                        onChange={(e) => setAsrModelId(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="mm-field">
                    <label className="mm-field-label">API 地址</label>
                    <input
                      type="text"
                      className="mm-input mm-input-sm"
                      placeholder="https://api.siliconflow.cn/v1"
                      value={asrBaseUrl}
                      onChange={(e) => setAsrBaseUrl(e.target.value)}
                    />
                  </div>
                  <div className="mm-field">
                    <label className="mm-field-label">API 密钥</label>
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="mm-input mm-input-sm"
                      placeholder="输入 API 密钥"
                      value={asrApiKey}
                      onChange={(e) => setAsrApiKey(e.target.value)}
                    />
                  </div>
                  <div className="dsh-card-footer">
                    <Button variant="secondary" size="xs" onClick={() => setCustomAsrOpen(false)}>
                      取消
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={asrBusy}
                      onClick={() => void handleSaveCustomAsr()}
                    >
                      保存
                    </Button>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="dsh-advanced-toggle"
                onClick={() => setAsrAdvOpen((v) => !v)}
              >
                {asrAdvOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>高级转写参数</span>
              </button>

              {asrAdvOpen && (
                <div className="dsh-advanced-body">
                  <div className="row-between">
                    <span className="small">主识别语种</span>
                    <SelectMenu<AsrLanguage>
                      value={asrSettings.language}
                      options={[...ASR_LANGUAGE_OPTIONS]}
                      align="right"
                      width={200}
                      size="sm"
                      ariaLabel="选择主识别语种"
                      onChange={(language) =>
                        void updateAsrSettings({ language }, '主识别语种已更新')
                      }
                    />
                  </div>
                  <div className="row-between">
                    <span className="small muted">预设目录</span>
                    <span className="small muted">
                      {ASR_PROVIDER_PRESETS.filter((p) => p.presetKey !== 'custom')
                        .map((p) => p.name)
                        .join(' · ')}
                    </span>
                  </div>
                  <div className="row-between">
                    <span className="small">启用说话人分离</span>
                    <Switch
                      size="sm"
                      checked={asrSettings.enableSpeakerDiarization}
                      ariaLabel="启用说话人分离"
                      onChange={(checked) =>
                        void updateAsrSettings({ enableSpeakerDiarization: checked })
                      }
                    />
                  </div>
                  <div className="row-between">
                    <div className="flat-row-main">
                      <span className="small">转写后自动 AI 校对逐字稿</span>
                      <div className="flat-row-desc">
                        使用当前纪要模型修正同音错字，保留原文可随时还原
                      </div>
                    </div>
                    <Switch
                      size="sm"
                      checked={asrSettings.autoProofreadTranscript}
                      ariaLabel="转写后自动 AI 校对逐字稿"
                      onChange={(checked) =>
                        void updateAsrSettings({ autoProofreadTranscript: checked })
                      }
                    />
                  </div>
                  <div className="mm-field">
                    <label className="mm-field-label">常用专有名词 / 热词（逗号或换行分隔）</label>
                    <textarea
                      className="mm-textarea"
                      rows={2}
                      placeholder="例如：知体还源、ST段抬高、医学复核、RPA"
                      value={glossaryDraft}
                      onChange={(e) => setGlossaryDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = parseGlossaryInput(glossaryDraft);
                        if (parsed.join('|') !== asrSettings.glossaryTerms.join('|')) {
                          void updateAsrSettings({ glossaryTerms: parsed }, '专有名词词表已保存');
                        }
                      }}
                    />
                  </div>
                  {activeAsrProvider && (
                    <div className="row-between">
                      <span className="small muted">当前切片策略</span>
                      <span className="small mono muted">
                        {activeAsrProvider.capabilities.supportsVerboseTimestamps
                          ? 'verbose_json'
                          : 'plain_text'}{' '}
                        · maxChunk {activeAsrProvider.capabilities.maxChunkSec}s
                      </span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <ModelPickerModal
        open={pickerState !== null}
        providerName={pickerState?.providerName}
        models={pickerModels}
        initialSelectedIds={pickerInitialSelectedIds}
        busy={pickerSaving}
        onClose={() => {
          if (!pickerSaving) setPickerState(null);
        }}
        onConfirm={handleConfirmModelPicker}
      />
    </div>
  );
}
