import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { utilityProcess, type UtilityProcess } from 'electron';
import { buildUtilityProcessAsrConfig } from './orchestrator';

const IDLE_SHUTDOWN_MS = 10_000;
const DEFAULT_PING_TIMEOUT_MS = 15_000;
const DEFAULT_TASK_IDLE_TIMEOUT_MS = 120_000;

let cachedEngineAvailable = false;

/**
 * Checks whether `sherpa-onnx-node` can be resolved WITHOUT loading the native ONNX addon
 * into the Electron Main process. All actual inference executes inside `asr-worker.js`.
 */
export function isLocalSherpaEngineAvailable(): boolean {
  if (cachedEngineAvailable) return true;
  try {
    const req = createRequire(import.meta.url);
    req.resolve('sherpa-onnx-node');
    cachedEngineAvailable = true;
    return true;
  } catch {
    return false;
  }
}

export interface SenseVoiceTask {
  chunkId: string;
  wavPath: string;
  startMs: number;
  endMs: number;
  padStartMs?: number;
  padEndMs?: number;
}

export interface SenseVoiceItemEvent {
  chunkId: string;
  index: number;
  total: number;
  rawText: string;
  cleanedText: string;
}

export interface SenseVoiceResult {
  chunkId: string;
  rawText: string;
  cleanedText: string;
}

export interface CamppEmbeddingResult {
  index: number;
  embedding: number[] | null;
}

export interface PyannoteDiarizeSegment {
  startMs: number;
  endMs: number;
  speakerIndex: number;
}

export interface LocalAsrWorkerResponse {
  reqId: string;
  type: 'pong' | 'sensevoice_item' | 'progress' | 'done' | 'error';
  code?: string;
  message?: string;
  chunkId?: string;
  index?: number;
  total?: number;
  done?: number;
  rawText?: string;
  cleanedText?: string;
  results?: SenseVoiceResult[];
  embeddings?: CamppEmbeddingResult[];
  segments?: PyannoteDiarizeSegment[];
  vadSegments?: Array<{ startMs: number; endMs: number }>;
}

interface PendingHandler {
  resolve: (msg: LocalAsrWorkerResponse) => void;
  reject: (err: Error) => void;
  onMessage?: (msg: LocalAsrWorkerResponse) => void;
  touchActivity?: () => void;
}

function makeAbortError(): Error {
  const err = new Error('USER_CANCELLED');
  err.name = 'AbortError';
  return err;
}

/**
 * Manages a short-lived Electron `utilityProcess` running `workers/asr-worker.js`.
 * Caps ONNX threads via `min(4, max(2, cpus - 2))` and exits after 10s idle to reclaim 1-3 GB RAM.
 */
export class LocalAsrWorkerClient {
  private child: UtilityProcess | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<string, PendingHandler>();

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.shutdown();
      }
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref();
  }

  private ensureSpawned(): UtilityProcess {
    if (this.child) return this.child;
    const cfg = buildUtilityProcessAsrConfig(cpus().length);
    const workerPath = join(__dirname, 'workers/asr-worker.js');
    const child = utilityProcess.fork(workerPath, [], {
      env: {
        ...process.env,
        OMP_NUM_THREADS: String(cfg.maxOnnxThreads),
        ORT_NUM_THREADS: String(cfg.maxOnnxThreads),
        MKL_NUM_THREADS: String(cfg.maxOnnxThreads),
      },
    });
    this.child = child;

    child.on('message', (msg: LocalAsrWorkerResponse) => {
      if (!msg?.reqId) return;
      const handler = this.pending.get(msg.reqId);
      if (!handler) return;

      if (msg.type === 'sensevoice_item' || msg.type === 'progress') {
        handler.touchActivity?.();
        handler.onMessage?.(msg);
        return;
      }

      this.pending.delete(msg.reqId);
      if (msg.type === 'error') {
        handler.reject(new Error(`${msg.code ?? 'WORKER_ERROR'}: ${msg.message ?? 'unknown'}`));
      } else {
        handler.resolve(msg);
      }
      if (this.pending.size === 0) {
        this.scheduleIdleShutdown();
      }
    });

    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        this.clearIdleTimer();
      }
      const err = new Error(`UTILITY_PROCESS_CRASH: asr-worker exited with code ${code}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });

    return child;
  }

  private sendRequest(
    payload: Record<string, unknown>,
    opts?: {
      signal?: AbortSignal;
      onMessage?: (msg: LocalAsrWorkerResponse) => void;
      idleTimeoutMs?: number;
    },
  ): Promise<LocalAsrWorkerResponse> {
    if (opts?.signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    this.clearIdleTimer();
    const child = this.ensureSpawned();
    const reqId = `req-${randomUUID().slice(0, 8)}`;
    const idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_TASK_IDLE_TIMEOUT_MS;

    return new Promise<LocalAsrWorkerResponse>((resolvePromise, rejectPromise) => {
      let timeoutTimer: NodeJS.Timeout | null = null;

      const clearReqTimer = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
      };

      const cleanupAbort = (): void => {
        clearReqTimer();
        if (opts?.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const resetReqTimer = (): void => {
        clearReqTimer();
        timeoutTimer = setTimeout(() => {
          if (!this.pending.has(reqId)) return;
          this.pending.delete(reqId);
          cleanupAbort();
          rejectPromise(new Error(`WORKER_TIMEOUT: asr-worker request timed out after ${idleTimeoutMs}ms`));
          this.shutdown();
        }, idleTimeoutMs);
        timeoutTimer.unref();
      };

      const onAbort = opts?.signal
        ? (): void => {
            if (!this.pending.has(reqId)) return;
            this.pending.delete(reqId);
            cleanupAbort();
            rejectPromise(makeAbortError());
            // Terminate CPU-bound worker immediately on cancellation.
            this.shutdown();
          }
        : undefined;

      if (opts?.signal && onAbort) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(reqId, {
        resolve: (msg) => {
          cleanupAbort();
          resolvePromise(msg);
        },
        reject: (err) => {
          cleanupAbort();
          rejectPromise(err);
        },
        onMessage: opts?.onMessage,
        touchActivity: resetReqTimer,
      });
      resetReqTimer();

      try {
        child.postMessage({ ...payload, reqId });
      } catch (err) {
        this.pending.delete(reqId);
        cleanupAbort();
        if (this.pending.size === 0) this.scheduleIdleShutdown();
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    }).finally(() => {
      if (this.pending.size === 0) {
        this.scheduleIdleShutdown();
      }
    });
  }

  async ping(): Promise<LocalAsrWorkerResponse> {
    return this.sendRequest({ type: 'ping' }, { idleTimeoutMs: DEFAULT_PING_TIMEOUT_MS });
  }

  async runSenseVoiceBatch(
    req: {
      modelPath: string;
      tokensPath: string;
      language?: string;
      useItn?: boolean;
      numThreads?: number;
      paddingMs?: number;
      tasks: SenseVoiceTask[];
    },
    opts?: {
      signal?: AbortSignal;
      onItem?: (item: SenseVoiceItemEvent) => void;
    },
  ): Promise<SenseVoiceResult[]> {
    if (req.tasks.length === 0) return [];
    const res = await this.sendRequest(
      {
        type: 'run_sensevoice_batch',
        modelPath: req.modelPath,
        tokensPath: req.tokensPath,
        language: req.language ?? 'zh',
        useItn: req.useItn !== false,
        numThreads: req.numThreads,
        paddingMs: req.paddingMs,
        tasks: req.tasks,
      },
      {
        signal: opts?.signal,
        onMessage: (msg) => {
          if (msg.type === 'sensevoice_item' && msg.chunkId && opts?.onItem) {
            opts.onItem({
              chunkId: msg.chunkId,
              index: msg.index ?? 0,
              total: msg.total ?? req.tasks.length,
              rawText: msg.rawText ?? '',
              cleanedText: msg.cleanedText ?? '',
            });
          }
        },
      },
    );
    return Array.isArray(res.results) ? res.results : [];
  }

  async extractCamppEmbeddings(
    req: {
      camppModelPath: string;
      numThreads?: number;
      wavPath: string;
      segments: Array<{ index: number; startMs: number; endMs: number }>;
    },
    opts?: {
      signal?: AbortSignal;
      onProgress?: (done: number, total: number) => void;
    },
  ): Promise<CamppEmbeddingResult[]> {
    if (req.segments.length === 0) return [];
    const res = await this.sendRequest(
      {
        type: 'extract_campp_embeddings',
        camppModelPath: req.camppModelPath,
        numThreads: req.numThreads,
        wavPath: req.wavPath,
        segments: req.segments,
      },
      {
        signal: opts?.signal,
        onMessage: (msg) => {
          if (msg.type === 'progress' && opts?.onProgress) {
            opts.onProgress(msg.done ?? 0, msg.total ?? req.segments.length);
          }
        },
      },
    );
    return Array.isArray(res.embeddings) ? res.embeddings : [];
  }

  async runPyannoteDiarization(
    req: {
      pyannoteModelPath: string;
      camppModelPath: string;
      numThreads?: number;
      wavPath: string;
      threshold?: number;
      numClusters?: number;
      minDurationOn?: number;
      minDurationOff?: number;
      estimatedDurationMs?: number;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<PyannoteDiarizeSegment[]> {
    const dynamicTimeoutMs =
      req.estimatedDurationMs && req.estimatedDurationMs > 0
        ? Math.min(30 * 60_000, Math.max(300_000, Math.round(req.estimatedDurationMs * 0.45)))
        : 300_000;
    const res = await this.sendRequest(
      {
        type: 'run_pyannote_diarize',
        pyannoteModelPath: req.pyannoteModelPath,
        camppModelPath: req.camppModelPath,
        numThreads: req.numThreads,
        wavPath: req.wavPath,
        threshold: req.threshold,
        numClusters: req.numClusters,
        minDurationOn: req.minDurationOn,
        minDurationOff: req.minDurationOff,
      },
      {
        signal: opts?.signal,
        idleTimeoutMs: dynamicTimeoutMs,
      },
    );
    return Array.isArray(res.segments) ? res.segments : [];
  }

  async runSileroVad(
    req: {
      sileroVadModelPath: string;
      numThreads?: number;
      wavPath: string;
      threshold?: number;
      minSilenceDuration?: number;
      minSpeechDuration?: number;
      maxSpeechDuration?: number;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<Array<{ startMs: number; endMs: number }>> {
    const res = await this.sendRequest(
      {
        type: 'run_silero_vad',
        sileroVadModelPath: req.sileroVadModelPath,
        numThreads: req.numThreads,
        wavPath: req.wavPath,
        threshold: req.threshold,
        minSilenceDuration: req.minSilenceDuration,
        minSpeechDuration: req.minSpeechDuration,
        maxSpeechDuration: req.maxSpeechDuration,
      },
      {
        signal: opts?.signal,
        idleTimeoutMs: Math.max(DEFAULT_TASK_IDLE_TIMEOUT_MS, 180_000),
      },
    );
    return Array.isArray(res.vadSegments) ? res.vadSegments : [];
  }

  shutdown(): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;

    if (this.pending.size > 0) {
      const abortErr = makeAbortError();
      for (const p of this.pending.values()) {
        p.reject(abortErr);
      }
      this.pending.clear();
    }

    if (!child) return;
    try {
      child.postMessage({ reqId: 'shutdown', type: 'shutdown' });
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 1_500).unref();
  }
}
