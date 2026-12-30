import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { BUILTIN_DETECTION_RULES } from '@shared/presets/detection-rules';
import { BUILTIN_PROMPT_TEMPLATES } from '@shared/presets/prompt-templates';
import {
  DEFAULT_ASR_SETTINGS,
  type AsrModelDownloadProgressEvent,
  type AsrProviderView,
  type AsrSettings,
  type LocalModelStatusView,
} from '@shared/types/asr';
import type { DetectionRule } from '@shared/types/detection';
import { DEFAULT_APP_SETTINGS, type AppSettings } from '@shared/types/ipc';
import type {
  FallbackChainEntryView,
  LlmModelView,
  LlmProviderView,
  PromptTemplate,
} from '@shared/types/llm';
import { useApp } from './AppContext';

export interface SettingsContextValue {
  loading: boolean;
  llmProviders: LlmProviderView[];
  llmModels: LlmModelView[];
  fallbackChain: FallbackChainEntryView[];
  appSettings: AppSettings;
  asrSettings: AsrSettings;
  asrProviders: AsrProviderView[];
  localModels: LocalModelStatusView[];
  downloadProgress: Record<string, AsrModelDownloadProgressEvent>;
  templates: PromptTemplate[];
  defaultTemplateId: string;
  detectionRules: DetectionRule[];

  refreshAll: () => Promise<void>;
  refreshAiAndAsr: () => Promise<void>;
  refreshTemplates: () => Promise<void>;
  refreshDetection: () => Promise<void>;
  refreshLocalModels: () => Promise<void>;
  clearDownloadProgress: (modelId: string) => void;
  updateAppSettings: (
    patch: Partial<AppSettings>,
    notice?: string,
  ) => Promise<AppSettings | null>;
  updateAsrSettings: (
    patch: Partial<AsrSettings>,
    notice?: string,
  ) => Promise<AsrSettings | null>;
  setDefaultTemplate: (templateId: string, notice?: string) => Promise<void>;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

function fallbackTemplates(): PromptTemplate[] {
  const now = Date.now();
  return BUILTIN_PROMPT_TEMPLATES.map((t) => ({ ...t, createdAt: now, updatedAt: now }));
}

function fallbackDetectionRules(): DetectionRule[] {
  const now = Date.now();
  return BUILTIN_DETECTION_RULES.map((r) => ({ ...r, createdAt: now, updatedAt: now }));
}

/**
 * Unified single-source-of-truth store for all Settings tabs.
 * Prevents drift when edits in one tab (e.g. saving an LLM provider with 1-key ASR auto-link,
 * toggling automation, or switching default templates) affect another tab.
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const { status, refreshStatus, pushToast } = useApp();

  const [loading, setLoading] = useState(false);
  const [llmProviders, setLlmProviders] = useState<LlmProviderView[]>([]);
  const [llmModels, setLlmModels] = useState<LlmModelView[]>([]);
  const [fallbackChain, setFallbackChain] = useState<FallbackChainEntryView[]>([]);
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [asrSettings, setAsrSettings] = useState<AsrSettings>(DEFAULT_ASR_SETTINGS);
  const [asrProviders, setAsrProviders] = useState<AsrProviderView[]>([]);
  const [localModels, setLocalModels] = useState<LocalModelStatusView[]>([]);
  const [downloadProgress, setDownloadProgress] = useState<
    Record<string, AsrModelDownloadProgressEvent>
  >({});
  const [templates, setTemplates] = useState<PromptTemplate[]>(() => fallbackTemplates());
  const [defaultTemplateId, setDefaultTemplateIdState] = useState<string>(
    status?.readiness?.defaultTemplateId || 'tpl-general',
  );
  const [detectionRules, setDetectionRules] = useState<DetectionRule[]>(() =>
    fallbackDetectionRules(),
  );

  useEffect(() => {
    if (status?.readiness?.defaultTemplateId) {
      setDefaultTemplateIdState(status.readiness.defaultTemplateId);
    }
  }, [status?.readiness?.defaultTemplateId]);

  const refreshAiAndAsr = useCallback(async () => {
    if (!window.meetmind) return;
    const [providersRes, modelsRes, chainRes, appCfgRes, asrCfgRes, asrProvsRes] =
      await Promise.allSettled([
        window.meetmind.listLlmProviders(),
        window.meetmind.listLlmModels(),
        window.meetmind.getFallbackChain('default'),
        window.meetmind.getAppSettings(),
        window.meetmind.getAsrSettings(),
        window.meetmind.listAsrProviders(),
      ]);
    let hadError = false;
    if (providersRes.status === 'fulfilled') setLlmProviders(providersRes.value);
    else hadError = true;
    if (modelsRes.status === 'fulfilled') setLlmModels(modelsRes.value);
    else hadError = true;
    if (chainRes.status === 'fulfilled') setFallbackChain(chainRes.value);
    else hadError = true;
    if (appCfgRes.status === 'fulfilled') setAppSettings(appCfgRes.value);
    else hadError = true;
    if (asrCfgRes.status === 'fulfilled') setAsrSettings(asrCfgRes.value);
    else hadError = true;
    if (asrProvsRes.status === 'fulfilled') setAsrProviders(asrProvsRes.value);
    else hadError = true;
    if (hadError) {
      pushToast('部分模型配置刷新失败，已保留当前视图', 'warn');
    }
    refreshStatus();
  }, [refreshStatus, pushToast]);

  const clearDownloadProgress = useCallback((modelId: string) => {
    setDownloadProgress((prev) => {
      if (!(modelId in prev)) return prev;
      const next = { ...prev };
      delete next[modelId];
      return next;
    });
  }, []);

  const refreshLocalModels = useCallback(async () => {
    if (!window.meetmind?.listAsrModels) return;
    const models = await window.meetmind.listAsrModels().catch(() => []);
    setLocalModels(models);
  }, []);

  const refreshTemplates = useCallback(async () => {
    if (!window.meetmind?.listTemplates) return;
    const list = await window.meetmind.listTemplates().catch(() => []);
    if (list.length > 0) setTemplates(list);
  }, []);

  const refreshDetection = useCallback(async () => {
    if (!window.meetmind?.listDetectionRules) return;
    const rules = await window.meetmind.listDetectionRules().catch(() => []);
    if (rules.length > 0) setDetectionRules(rules);
  }, []);

  const refreshAll = useCallback(async () => {
    if (!window.meetmind) return;
    setLoading(true);
    try {
      await Promise.all([
        refreshAiAndAsr(),
        refreshLocalModels(),
        refreshTemplates(),
        refreshDetection(),
      ]);
    } finally {
      setLoading(false);
    }
  }, [refreshAiAndAsr, refreshLocalModels, refreshTemplates, refreshDetection]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!window.meetmind?.onAsrModelDownloadProgress) return;
    return window.meetmind.onAsrModelDownloadProgress((evt) => {
      if (evt.status === 'not_installed') {
        clearDownloadProgress(evt.modelId);
        void refreshLocalModels();
        return;
      }
      setDownloadProgress((prev) => ({ ...prev, [evt.modelId]: evt }));
      if (evt.status === 'installed') {
        pushToast('离线语音包下载并校验完成', 'ok');
        void refreshLocalModels();
        refreshStatus();
      } else if (evt.status === 'error' || evt.status === 'corrupted') {
        if (evt.errorMessage) pushToast(evt.errorMessage, 'danger');
        void refreshLocalModels();
      }
    });
  }, [clearDownloadProgress, refreshLocalModels, refreshStatus, pushToast]);

  const updateAppSettings = useCallback(
    async (patch: Partial<AppSettings>, notice?: string): Promise<AppSettings | null> => {
      if (!window.meetmind) return null;
      try {
        const updated = await window.meetmind.updateAppSettings(patch);
        setAppSettings(updated);
        refreshStatus();
        if (notice) pushToast(notice, 'ok');
        return updated;
      } catch (err) {
        pushToast(
          err instanceof Error ? `保存模型路由设置失败：${err.message}` : '保存模型路由设置失败',
          'danger',
        );
        return null;
      }
    },
    [refreshStatus, pushToast],
  );

  const updateAsrSettings = useCallback(
    async (patch: Partial<AsrSettings>, notice?: string): Promise<AsrSettings | null> => {
      if (!window.meetmind) return null;
      try {
        const updated = await window.meetmind.updateAsrSettings(patch);
        setAsrSettings(updated);
        refreshStatus();
        if (notice) pushToast(notice, 'ok');
        return updated;
      } catch (err) {
        pushToast(
          err instanceof Error ? `保存转写设置失败：${err.message}` : '保存转写设置失败',
          'danger',
        );
        return null;
      }
    },
    [refreshStatus, pushToast],
  );

  const setDefaultTemplate = useCallback(
    async (templateId: string, notice = '默认纪要模板已更新') => {
      const prevTemplateId = defaultTemplateId;
      setDefaultTemplateIdState(templateId);
      if (!window.meetmind) return;
      try {
        const res = await window.meetmind.setDefaultTemplate(templateId);
        setDefaultTemplateIdState(res.defaultTemplateId);
        refreshStatus();
        if (notice) pushToast(notice, 'ok');
      } catch (err) {
        setDefaultTemplateIdState(prevTemplateId);
        pushToast(
          err instanceof Error ? `设置默认模板失败：${err.message}` : '设置默认模板失败',
          'danger',
        );
      }
    },
    [defaultTemplateId, refreshStatus, pushToast],
  );

  const value = useMemo<SettingsContextValue>(
    () => ({
      loading,
      llmProviders,
      llmModels,
      fallbackChain,
      appSettings,
      asrSettings,
      asrProviders,
      localModels,
      downloadProgress,
      templates,
      defaultTemplateId,
      detectionRules,
      refreshAll,
      refreshAiAndAsr,
      refreshTemplates,
      refreshDetection,
      refreshLocalModels,
      clearDownloadProgress,
      updateAppSettings,
      updateAsrSettings,
      setDefaultTemplate,
    }),
    [
      loading,
      llmProviders,
      llmModels,
      fallbackChain,
      appSettings,
      asrSettings,
      asrProviders,
      localModels,
      downloadProgress,
      templates,
      defaultTemplateId,
      detectionRules,
      refreshAll,
      refreshAiAndAsr,
      refreshTemplates,
      refreshDetection,
      refreshLocalModels,
      clearDownloadProgress,
      updateAppSettings,
      updateAsrSettings,
      setDefaultTemplate,
    ],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) {
    throw new Error('useSettings must be used inside <SettingsProvider>.');
  }
  return ctx;
}
