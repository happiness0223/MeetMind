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

export interface WorkerProcessLike {
  on(event: 'message', listener: (msg: LocalAsrWorkerResponse) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  kill(): boolean | void;
}

export interface LocalAsrWorkerClientOptions {
  forkWorker?: (workerPath: string, env: NodeJS.ProcessEnv) => WorkerProcessLike;
  idleShutdownMs?: number;
}

interface QueuedRequest {
  reqId: string;
  payload: Record<string, unknown>;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  onMessage?: (msg: LocalAsrWorkerResponse) => void;
  resolve: (msg: LocalAsrWorkerResponse) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
  timeoutTimer: NodeJS.Timeout | null;
  settled: boolean;
}

function makeAbortError(): Error {
  const err = new Error('USER_CANCELLED');
  err.name = 'AbortError';
  return err;
}

function defaultForkWorker(workerPath: string, env: NodeJS.ProcessEnv): UtilityProcess {
  return utilityProcess.fork(workerPath, [], { env });
}

/**
 * Manages a short-lived Electron `utilityProcess` running `workers/asr-worker.js`.
 * Caps ONNX threads via `min(4, max(2, cpus - 2))` and exits after 10s idle to reclaim 1-3 GB RAM.
 *
 * Requests are serialized in a FIFO queue because ONNX inference runs synchronously on the worker's
 * event loop. Cancelling or timing out a single request only rejects that request:
 * - Queued requests are removed without disturbing the active worker.
 * - Active requests terminate the stuck worker and immediately respawn a clean worker for queued tasks.
 */
export class LocalAsrWorkerClient {
  private child: WorkerProcessLike | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private active: QueuedRequest | null = null;
  private readonly queue: QueuedRequest[] = [];
  private readonly forkWorker: (workerPath: string, env: NodeJS.ProcessEnv) => WorkerProcessLike;
  private readonly idleShutdownMs: number;

  constructor(options: LocalAsrWorkerClientOptions = {}) {
    this.forkWorker = options.forkWorker ?? defaultForkWorker;
    this.idleShutdownMs = options.idleShutdownMs ?? IDLE_SHUTDOWN_MS;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.active || this.queue.length > 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0) {
        this.terminateChildOnly();
      }
    }, this.idleShutdownMs);
    this.idleTimer.unref();
  }

  private cleanupRequest(req: QueuedRequest): void {
    if (req.timeoutTimer) {
      clearTimeout(req.timeoutTimer);
      req.timeoutTimer = null;
    }
    if (req.signal && req.onAbort) {
      req.signal.removeEventListener('abort', req.onAbort);
    }
  }

  private terminateChildOnly(): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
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

  private ensureSpawned(): WorkerProcessLike {
    if (this.child) return this.child;
    const cfg = buildUtilityProcessAsrConfig(cpus().length);
    const workerPath = join(__dirname, 'workers/asr-worker.js');
    const child = this.forkWorker(workerPath, {
      ...process.env,
      OMP_NUM_THREADS: String(cfg.maxOnnxThreads),
      ORT_NUM_THREADS: String(cfg.maxOnnxThreads),
      MKL_NUM_THREADS: String(cfg.maxOnnxThreads),
    });
    this.child = child;

    child.on('message', (msg: LocalAsrWorkerResponse) => {
      if (this.child !== child) return;
      if (!msg?.reqId) return;
      const current = this.active;
      if (!current || current.reqId !== msg.reqId || current.settled) return;

      if (msg.type === 'sensevoice_item' || msg.type === 'progress') {
        this.resetActiveTimer(current);
        current.onMessage?.(msg);
        return;
      }

      current.settled = true;
      this.active = null;
      this.cleanupRequest(current);
      if (msg.type === 'error') {
        current.reject(new Error(`${msg.code ?? 'WORKER_ERROR'}: ${msg.message ?? 'unknown'}`));
      } else {
        current.resolve(msg);
      }
      this.pumpQueue();
    });

    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.clearIdleTimer();

      const current = this.active;
      if (current && !current.settled) {
        current.settled = true;
        this.active = null;
        this.cleanupRequest(current);
        current.reject(new Error(`UTILITY_PROCESS_CRASH: asr-worker exited with code ${code}`));
      }
      // Continue processing any queued requests on a fresh worker rather than failing them collaterally.
      this.pumpQueue();
    });

    return child;
  }

  private resetActiveTimer(req: QueuedRequest): void {
    if (req.timeoutTimer) {
      clearTimeout(req.timeoutTimer);
      req.timeoutTimer = null;
    }
    req.timeoutTimer = setTimeout(() => {
      if (req.settled || this.active !== req) return;
      req.settled = true;
      this.active = null;
      this.cleanupRequest(req);
      // Terminate stuck CPU-bound worker, reject ONLY this request, then continue queue.
      this.terminateChildOnly();
      req.reject(
        new Error(`WORKER_TIMEOUT: asr-worker request timed out after ${req.idleTimeoutMs}ms`),
      );
      this.pumpQueue();
    }, req.idleTimeoutMs);
    req.timeoutTimer.unref();
  }

  private pumpQueue(): void {
    if (this.active) return;

    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      if (next.signal?.aborted) {
        next.settled = true;
        this.cleanupRequest(next);
        next.reject(makeAbortError());
        continue;
      }

      this.clearIdleTimer();
      this.active = next;
      const child = this.ensureSpawned();
      this.resetActiveTimer(next);

      try {
        child.postMessage({ ...next.payload, reqId: next.reqId });
        return;
      } catch (err) {
        next.settled = true;
        this.active = null;
        this.cleanupRequest(next);
        next.reject(err instanceof Error ? err : new Error(String(err)));
        // Continue loop to dispatch remaining queued requests.
      }
    }

    this.scheduleIdleShutdown();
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
    const reqId = `req-${randomUUID().slice(0, 8)}`;
    const idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_TASK_IDLE_TIMEOUT_MS;

    return new Promise<LocalAsrWorkerResponse>((resolvePromise, rejectPromise) => {
      const req: QueuedRequest = {
        reqId,
        payload,
        idleTimeoutMs,
        signal: opts?.signal,
        onMessage: opts?.onMessage,
        resolve: resolvePromise,
        reject: rejectPromise,
        timeoutTimer: null,
        settled: false,
      };

      if (opts?.signal) {
        const onAbort = (): void => {
          if (req.settled) return;
          req.settled = true;
          this.cleanupRequest(req);

          if (this.active === req) {
            this.active = null;
            // Terminate CPU-bound worker immediately on active request cancellation,
            // without rejecting other queued requests.
            this.terminateChildOnly();
            req.reject(makeAbortError());
            this.pumpQueue();
          } else {
            const idx = this.queue.indexOf(req);
            if (idx >= 0) this.queue.splice(idx, 1);
            req.reject(makeAbortError());
            if (!this.active && this.queue.length === 0) {
              this.scheduleIdleShutdown();
            }
          }
        };
        req.onAbort = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push(req);
      this.pumpQueue();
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
    const abortErr = makeAbortError();
    if (this.active && !this.active.settled) {
      const current = this.active;
      this.active = null;
      current.settled = true;
      this.cleanupRequest(current);
      current.reject(abortErr);
    }
    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      if (!queued.settled) {
        queued.settled = true;
        this.cleanupRequest(queued);
        queued.reject(abortErr);
      }
    }
    this.terminateChildOnly();
  }
}
