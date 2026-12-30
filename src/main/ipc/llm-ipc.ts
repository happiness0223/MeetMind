import { z } from 'zod';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type {
  FallbackChainEntryView,
  FallbackChainSaveInput,
  LlmDeleteProviderResult,
  LlmFetchModelsInput,
  LlmFetchModelsResult,
  LlmModelUpsertInput,
  LlmModelView,
  LlmProviderUpsertInput,
  LlmProviderView,
  LlmTestConnectionInput,
  LlmTestConnectionResult,
} from '@shared/types/llm';
import type { LlmProviderService } from '../llm/provider-service';

export interface LlmIpcMainLike {
  handle(
    channel: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any, ...args: any[]) => any,
  ): void;
}

const protocolSchema = z.enum(['openai_compatible', 'gemini_native', 'anthropic_native']);
const safeIdSchema = z.string().trim().min(1).max(160);

const paramProfileSchema = z
  .object({
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
    supportsTemperature: z.boolean().optional(),
    supportsStreamUsage: z.boolean().optional(),
    extraBody: z.record(z.string(), z.unknown()).optional(),
  })
  .optional();

const modelUpsertSchema = z.object({
  id: safeIdSchema.optional(),
  providerId: safeIdSchema,
  modelId: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(120),
  contextWindow: z.number().int().min(1_024).max(4_000_000).optional(),
  maxOutputTokens: z.number().int().min(128).max(262_144).optional(),
  supportsVision: z.boolean().optional(),
  isReasoning: z.boolean().optional(),
  paramProfile: paramProfileSchema,
  isEnabled: z.boolean().optional(),
});

const batchModelItemSchema = modelUpsertSchema.omit({ providerId: true });

const fallbackChainSaveSchema = z.object({
  chainName: z.string().trim().min(1).max(64).optional(),
  entries: z
    .array(
      z.object({
        modelRowId: safeIdSchema,
        isEnabled: z.boolean(),
      }),
    )
    .max(50),
});

const testConnectionSchema = z.union([
  z.object({
    providerId: safeIdSchema,
    modelRowId: safeIdSchema.optional(),
    modelId: z.string().trim().min(1).max(200).optional(),
  }),
  z.object({
    draft: z.object({
      protocol: protocolSchema,
      baseUrl: z.string().trim().min(1).max(500),
      modelId: z.string().trim().min(1).max(200),
      apiKey: z.string().max(4_096).nullable().optional(),
      customHeaders: z.record(z.string(), z.string().max(4_096)).optional(),
      isLocal: z.boolean().optional(),
      allowInsecureLanHttp: z.boolean().optional(),
      ttfbTimeoutMs: z.number().int().min(50).max(600_000).optional(),
    }),
  }),
]);

const providerUpsertSchema = z.object({
  id: safeIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  presetKey: z.string().trim().max(64).nullable().optional(),
  protocol: protocolSchema,
  baseUrl: z.string().trim().min(1).max(512),
  defaultModel: z.string().trim().max(200).nullable().optional(),
  isLocal: z.boolean().optional(),
  apiKey: z.string().max(4_096).nullable().optional(),
  customHeaders: z.record(z.string(), z.string().max(4_096)).nullable().optional(),
  apiKeyRequired: z.boolean().optional(),
  allowInsecureLanHttp: z.boolean().optional(),
  ttfbTimeoutMs: z.number().int().min(50).max(600_000).optional(),
  isEnabled: z.boolean().optional(),
});

const fetchModelsSchema = z.union([
  z.object({ providerId: safeIdSchema }),
  z.object({
    draft: z.object({
      protocol: protocolSchema,
      baseUrl: z.string().trim().min(1).max(512),
      apiKey: z.string().max(4_096).nullable().optional(),
      isLocal: z.boolean().optional(),
      allowInsecureLanHttp: z.boolean().optional(),
      customHeaders: z.record(z.string(), z.string().max(4_096)).optional(),
      ttfbTimeoutMs: z.number().int().min(50).max(600_000).optional(),
    }),
  }),
]);

/**
 * Registers LLM Provider CRUD, model list management, fallback chain persistence,
 * model discovery, and connection test IPC handlers for Main process.
 * Strictly returns masked `LlmProviderView` objects — raw API keys and secret headers
 * never cross the IPC boundary.
 */
export function registerLlmIpcHandlers(
  ipcMain: LlmIpcMainLike,
  service: LlmProviderService,
  onConfigChanged?: () => void,
): void {
  ipcMain.handle(IPC_CHANNELS.LLM_LIST_PROVIDERS, (): LlmProviderView[] => {
    return service.listProviders();
  });

  ipcMain.handle(
    IPC_CHANNELS.LLM_UPSERT_PROVIDER,
    (_evt, rawInput: LlmProviderUpsertInput): Promise<LlmProviderView> => {
      const parsed = providerUpsertSchema.parse(rawInput);
      return service.upsertProvider(parsed);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_DELETE_PROVIDER,
    (_evt, providerId: string): LlmDeleteProviderResult => {
      return service.deleteProvider(safeIdSchema.parse(providerId));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_FETCH_MODELS,
    (_evt, rawInput: LlmFetchModelsInput): Promise<LlmFetchModelsResult> => {
      const parsed = fetchModelsSchema.parse(rawInput);
      return service.fetchModels(parsed);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_LIST_MODELS,
    (_evt, providerId?: string): LlmModelView[] => {
      const id =
        providerId === undefined || providerId === null
          ? undefined
          : safeIdSchema.parse(providerId);
      return service.listConfiguredModels(id);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_UPSERT_MODEL,
    (_evt, raw: LlmModelUpsertInput): LlmModelView => {
      const parsed = modelUpsertSchema.parse(raw);
      const saved = service.upsertModel(parsed);
      onConfigChanged?.();
      return saved;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_BATCH_UPSERT_MODELS,
    (
      _evt,
      providerId: string,
      models: Array<Omit<LlmModelUpsertInput, 'providerId'>>,
    ): LlmModelView[] => {
      const validProviderId = safeIdSchema.parse(providerId);
      const validModels = z.array(batchModelItemSchema).max(200).parse(models);
      const saved = service.batchUpsertModels(validProviderId, validModels);
      onConfigChanged?.();
      return saved;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_DELETE_MODEL,
    (_evt, modelRowId: string): { deleted: boolean } => {
      const res = service.deleteModel(safeIdSchema.parse(modelRowId));
      if (res.deleted) onConfigChanged?.();
      return res;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_GET_FALLBACK_CHAIN,
    (_evt, chainName?: string): FallbackChainEntryView[] => {
      const name =
        chainName === undefined || chainName === null
          ? 'default'
          : z.string().trim().min(1).max(64).parse(chainName);
      return service.getFallbackChain(name);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_SAVE_FALLBACK_CHAIN,
    (_evt, raw: FallbackChainSaveInput): FallbackChainEntryView[] => {
      const parsed = fallbackChainSaveSchema.parse(raw);
      const saved = service.saveFallbackChain(parsed);
      onConfigChanged?.();
      return saved;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.LLM_TEST_CONNECTION,
    (_evt, raw: LlmTestConnectionInput): Promise<LlmTestConnectionResult> => {
      const parsed = testConnectionSchema.parse(raw);
      return service.testConnection(parsed);
    },
  );
}
