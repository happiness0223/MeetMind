import { z } from 'zod';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type {
  AsrDeleteProviderResult,
  AsrProviderUpsertInput,
  AsrProviderView,
  AsrSettings,
  AsrTestProviderInput,
  AsrTestProviderResult,
  LocalModelPack,
  LocalModelStatusView,
  ModelDownloadMirror,
} from '@shared/types/asr';
import type { AsrProviderService } from '../asr/asr-provider-service';
import type { ModelDownloader } from '../asr/model-downloader';

export interface AsrIpcMainLike {
  handle(
    channel: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any, ...args: any[]) => any,
  ): void;
}

const SafeIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

const EchoConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    correlationThreshold: z.number().min(0.1).max(0.95).optional(),
    lagRangeMs: z.tuple([z.number(), z.number()]).optional(),
    reestimateIntervalMs: z.number().min(10_000).max(300_000).optional(),
    textOverlapWindowMs: z.tuple([z.number(), z.number()]).optional(),
    textSimilarityThreshold: z.number().min(0.3).max(0.98).optional(),
  })
  .optional();

const AsrSettingsPatchSchema = z.object({
  mode: z.enum(['local_sherpa', 'cloud_openai_compat']).optional(),
  activeAsrProviderId: SafeIdSchema.nullable().optional(),
  autoProcessAfterRecording: z.boolean().optional(),
  autoSummarizeAfterAsr: z.boolean().optional(),
  autoProcessRecovered: z.boolean().optional(),
  echoSuppressionPolicy: z.enum(['auto', 'always_on', 'always_off']).optional(),
  echoConfig: EchoConfigPatchSchema,
  preferredMirror: z.enum(['auto', 'modelscope', 'hf_mirror', 'github']).optional(),
  enableSpeakerDiarization: z.boolean().optional(),
  maxThreads: z.number().int().min(1).max(8).optional(),
  language: z.enum(['zh', 'auto', 'en', 'yue', 'ja', 'ko']).optional(),
  diarizationSensitivity: z.enum(['conservative', 'balanced', 'sensitive']).optional(),
  glossaryTerms: z.array(z.string().trim().max(48)).max(100).optional(),
  autoProofreadTranscript: z.boolean().optional(),
});

const CapabilitiesSchema = z.object({
  supportsVerboseTimestamps: z.boolean(),
  maxChunkSec: z.number().min(5).max(600),
  preferredFormat: z.enum(['mp3_48k_16k_mono', 'flac_16k_mono']),
  maxUploadBytes: z.number().min(1024 * 1024).max(100 * 1024 * 1024),
  chinesePromptHint: z.string().max(200).optional(),
});

const AsrProviderUpsertSchema = z.object({
  id: SafeIdSchema.optional(),
  name: z.string().min(1).max(120),
  presetKey: z.string().max(64).nullable().optional(),
  baseUrl: z.string().min(1).max(512),
  modelId: z.string().min(1).max(200),
  linkedLlmProviderId: SafeIdSchema.nullable().optional(),
  isLocal: z.boolean().optional(),
  apiKey: z.string().max(4096).nullable().optional(),
  customHeaders: z.record(z.string(), z.string()).nullable().optional(),
  allowInsecureLanHttp: z.boolean().optional(),
  capabilities: CapabilitiesSchema,
  isEnabled: z.boolean().optional(),
});

const AsrTestProviderSchema = z.union([
  z.object({ providerId: SafeIdSchema }),
  z.object({
    draft: z.object({
      baseUrl: z.string().min(1).max(512),
      modelId: z.string().min(1).max(200),
      linkedLlmProviderId: SafeIdSchema.nullable().optional(),
      apiKey: z.string().max(4096).nullable().optional(),
      customHeaders: z.record(z.string(), z.string()).optional(),
      isLocal: z.boolean().optional(),
      allowInsecureLanHttp: z.boolean().optional(),
      capabilities: CapabilitiesSchema.partial().optional(),
    }),
  }),
]);

const LocalModelIdSchema = z.enum([
  'silero_vad',
  'sensevoice_small_int8',
  'pyannote_seg_3',
  'campp_speaker_sv',
]);

const DownloadMirrorSchema = z.enum(['auto', 'modelscope', 'hf_mirror', 'github']).optional();

export interface RegisterAsrIpcOptions {
  modelDownloader?: ModelDownloader;
  openModelsDir?: () => Promise<{ opened: boolean }>;
}

/**
 * Registers ASR settings, encrypted cloud ASR provider CRUD, and optional local model downloader IPCs.
 * Strictly returns masked `AsrProviderView` objects — raw keys never cross IPC.
 */
export function registerAsrIpcHandlers(
  ipcMain: AsrIpcMainLike,
  service: AsrProviderService,
  onSettingsChanged?: (settings: AsrSettings) => void,
  options?: RegisterAsrIpcOptions,
): void {
  ipcMain.handle(IPC_CHANNELS.ASR_GET_SETTINGS, (): AsrSettings => {
    return service.getSettings();
  });

  ipcMain.handle(
    IPC_CHANNELS.ASR_UPDATE_SETTINGS,
    (_evt, rawPatch: Partial<AsrSettings>): AsrSettings => {
      const patch = AsrSettingsPatchSchema.parse(rawPatch ?? {}) as Partial<AsrSettings>;
      const updated = service.updateSettings(patch);
      onSettingsChanged?.(updated);
      return updated;
    },
  );

  ipcMain.handle(IPC_CHANNELS.ASR_LIST_PROVIDERS, (): AsrProviderView[] => {
    return service.listProviders();
  });

  ipcMain.handle(
    IPC_CHANNELS.ASR_UPSERT_PROVIDER,
    (_evt, rawInput: AsrProviderUpsertInput): AsrProviderView => {
      const input = AsrProviderUpsertSchema.parse(rawInput);
      const saved = service.upsertProvider(input);
      onSettingsChanged?.(service.getSettings());
      return saved;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ASR_DELETE_PROVIDER,
    (_evt, providerId: string): AsrDeleteProviderResult => {
      const validId = SafeIdSchema.parse(providerId);
      const res = service.deleteProvider(validId);
      if (res.deleted) {
        onSettingsChanged?.(service.getSettings());
      }
      return res;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ASR_TEST_PROVIDER,
    (_evt, rawInput: AsrTestProviderInput): Promise<AsrTestProviderResult> => {
      const input = AsrTestProviderSchema.parse(rawInput);
      return service.testProvider(input);
    },
  );

  if (options?.modelDownloader) {
    const downloader = options.modelDownloader;
    ipcMain.handle(IPC_CHANNELS.ASR_LIST_MODELS, (): LocalModelStatusView[] => {
      return downloader.listLocalModelStatuses();
    });

    ipcMain.handle(
      IPC_CHANNELS.ASR_DOWNLOAD_MODEL,
      (
        _evt,
        rawInput: { modelId: LocalModelPack['id']; mirror?: ModelDownloadMirror },
      ): Promise<{ started: boolean }> => {
        const parsed = z
          .object({ modelId: LocalModelIdSchema, mirror: DownloadMirrorSchema })
          .parse(rawInput);
        return downloader.downloadModel(parsed.modelId, parsed.mirror ?? 'auto');
      },
    );

    ipcMain.handle(
      IPC_CHANNELS.ASR_CANCEL_MODEL_DOWNLOAD,
      (_evt, modelId: LocalModelPack['id']): { cancelled: boolean } => {
        return downloader.cancelDownload(LocalModelIdSchema.parse(modelId));
      },
    );

    ipcMain.handle(
      IPC_CHANNELS.ASR_DELETE_MODEL,
      (_evt, modelId: LocalModelPack['id']): { deleted: boolean } => {
        const res = downloader.deleteModel(LocalModelIdSchema.parse(modelId));
        if (res.deleted) {
          onSettingsChanged?.(service.getSettings());
        }
        return res;
      },
    );

    ipcMain.handle(IPC_CHANNELS.ASR_OPEN_MODELS_DIR, async (): Promise<{ opened: boolean }> => {
      if (!options.openModelsDir) return { opened: false };
      return options.openModelsDir();
    });
  }
}
