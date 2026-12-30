import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus } from 'node:os';
import { buildUtilityProcessAsrConfig, cleanSenseVoiceOutput } from '../pipeline/orchestrator';

/**
 * Short-lived Electron `utilityProcess` worker for local offline speech inference (`sherpa-onnx-node`).
 *
 * CRITICAL INVARIANTS:
 * 1. If `sherpaOnnx.setExternalBufferEnabled` exists, call it with `false` BEFORE loading any ONNX model.
 * 2. Always pass `enableExternalBuffer = false` to `SpeakerEmbeddingExtractor.compute(stream, false)`
 *    (sherpa-onnx-node 2.0.4 defaults it to `true`, which can crash Electron's V8 Memory Cage).
 * 3. Exiting this worker process after 10s idle immediately reclaims 1-3 GB ONNX Runtime CPU arena RAM.
 */
const loadNativeModule = createRequire(import.meta.url);

const TARGET_SAMPLE_RATE = 16_000;
const MAX_PYANNOTE_DURATION_MS = 3 * 60 * 60 * 1000; // 3 hours guard
const MAX_WAV_CHANNELS = 8;
const MAX_WAV_SAMPLE_RATE = 192_000;
const MAX_WAV_SLICE_BYTES = 512 * 1024 * 1024; // 512 MB raw PCM ceiling

interface OfflineStreamLike {
  acceptWaveform(obj: { sampleRate: number; samples: Float32Array }): void;
}

interface OfflineRecognizerLike {
  createStream(): OfflineStreamLike;
  decode(stream: OfflineStreamLike): void;
  getResult(stream: OfflineStreamLike): { text?: string };
}

interface EmbeddingStreamLike {
  acceptWaveform(obj: { sampleRate: number; samples: Float32Array }): void;
  inputFinished(): void;
}

interface SpeakerEmbeddingExtractorLike {
  dim: number;
  createStream(): EmbeddingStreamLike;
  isReady(stream: EmbeddingStreamLike): boolean;
  compute(stream: EmbeddingStreamLike, enableExternalBuffer?: boolean): Float32Array;
}

interface OfflineSpeakerDiarizationLike {
  sampleRate: number;
  process(samples: Float32Array): Array<{ start: number; end: number; speaker: number }>;
}

interface VadSpeechSegmentLike {
  start: number;
  samples: Float32Array;
}

interface VadLike {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): VadSpeechSegmentLike;
  pop(): void;
  flush(): void;
  reset(): void;
}

interface SherpaModuleLike {
  setExternalBufferEnabled?: (enabled: boolean) => void;
  OfflineRecognizer?: new (config: unknown) => OfflineRecognizerLike;
  SpeakerEmbeddingExtractor?: new (config: unknown) => SpeakerEmbeddingExtractorLike;
  OfflineSpeakerDiarization?: new (config: unknown) => OfflineSpeakerDiarizationLike;
  Vad?: new (config: unknown, bufferSizeInSeconds: number) => VadLike;
}

type WorkerRequest =
  | { reqId: string; type: 'ping' }
  | { reqId: string; type: 'shutdown' }
  | {
      reqId: string;
      type: 'run_sensevoice_batch';
      modelPath: string;
      tokensPath: string;
      language?: string;
      useItn?: boolean;
      numThreads?: number;
      paddingMs?: number;
      tasks: Array<{
        chunkId: string;
        wavPath: string;
        startMs: number;
        endMs: number;
        padStartMs?: number;
        padEndMs?: number;
      }>;
    }
  | {
      reqId: string;
      type: 'extract_campp_embeddings';
      camppModelPath: string;
      numThreads?: number;
      wavPath: string;
      segments: Array<{ index: number; startMs: number; endMs: number }>;
    }
  | {
      reqId: string;
      type: 'run_pyannote_diarize';
      pyannoteModelPath: string;
      camppModelPath: string;
      numThreads?: number;
      wavPath: string;
      threshold?: number;
      numClusters?: number;
      minDurationOn?: number;
      minDurationOff?: number;
    }
  | {
      reqId: string;
      type: 'run_silero_vad';
      sileroVadModelPath: string;
      numThreads?: number;
      wavPath: string;
      threshold?: number;
      minSilenceDuration?: number;
      minSpeechDuration?: number;
      maxSpeechDuration?: number;
    };

function loadSherpaOrNull(): SherpaModuleLike | null {
  try {
    const mod = loadNativeModule('sherpa-onnx-node') as SherpaModuleLike;
    if (typeof mod.setExternalBufferEnabled === 'function') {
      mod.setExternalBufferEnabled(false);
    }
    return mod;
  } catch {
    return null;
  }
}

interface WavHeaderInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
  durationMs: number;
}

function parseWavHeader(fd: number): WavHeaderInfo {
  const riff = Buffer.alloc(12);
  if (readSync(fd, riff, 0, 12, 0) < 12) {
    throw new Error('INVALID_WAV: file header truncated');
  }
  if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('INVALID_WAV: missing RIFF/WAVE header');
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  const chunkHeader = Buffer.alloc(8);
  while (offset < 1024 * 1024 * 16) {
    const n = readSync(fd, chunkHeader, 0, 8, offset);
    if (n < 8) break;
    const chunkId = chunkHeader.toString('ascii', 0, 4);
    const chunkSize = chunkHeader.readUInt32LE(4);
    const payloadOffset = offset + 8;

    if (chunkId === 'fmt ' && chunkSize >= 16) {
      const fmtBuf = Buffer.alloc(Math.min(chunkSize, 40));
      readSync(fd, fmtBuf, 0, fmtBuf.length, payloadOffset);
      audioFormat = fmtBuf.readUInt16LE(0);
      channels = fmtBuf.readUInt16LE(2);
      sampleRate = fmtBuf.readUInt32LE(4);
      bitsPerSample = fmtBuf.readUInt16LE(14);
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataSize = chunkSize;
      break;
    }

    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    channels <= 0 ||
    channels > MAX_WAV_CHANNELS ||
    sampleRate <= 0 ||
    sampleRate > MAX_WAV_SAMPLE_RATE
  ) {
    throw new Error(
      `UNSUPPORTED_WAV: expected 16-bit PCM (format=${audioFormat}, bits=${bitsPerSample}, ch=${channels}, sr=${sampleRate})`,
    );
  }
  if (dataOffset < 0) {
    return { sampleRate, channels, bitsPerSample, dataOffset: 0, dataSize: 0, durationMs: 0 };
  }

  // Clamp declared dataSize to actual file bytes (handles unfinalized crash-recovery WAV headers
  // where chunkSize may be 0 or 0xFFFFFFFF).
  const fileSize = fstatSync(fd).size;
  const availableBytes = Math.max(0, fileSize - dataOffset);
  const clampedDataSize =
    dataSize > 0 && dataSize <= availableBytes ? dataSize : availableBytes;

  if (clampedDataSize <= 0) {
    return { sampleRate, channels, bitsPerSample, dataOffset, dataSize: 0, durationMs: 0 };
  }

  const bytesPerFrame = channels * 2;
  const totalFrames = Math.floor(clampedDataSize / bytesPerFrame);
  const durationMs = Math.round((totalFrames / sampleRate) * 1000);
  return { sampleRate, channels, bitsPerSample, dataOffset, dataSize: clampedDataSize, durationMs };
}

function linearResampleMono(
  samples: Float32Array,
  srcRate: number,
  dstRate: number,
): Float32Array {
  if (srcRate === dstRate || samples.length === 0) return samples;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = srcPos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

function readWavSliceFloat32(
  wavPath: string,
  startMs?: number,
  endMs?: number,
): { sampleRate: number; samples: Float32Array; durationMs: number } {
  const fd = openSync(wavPath, 'r');
  try {
    const header = parseWavHeader(fd);
    if (header.dataSize === 0) {
      return { sampleRate: TARGET_SAMPLE_RATE, samples: new Float32Array(0), durationMs: 0 };
    }

    const bytesPerFrame = header.channels * 2;
    const totalFrames = Math.floor(header.dataSize / bytesPerFrame);
    const startFrame =
      startMs !== undefined
        ? Math.max(0, Math.min(totalFrames, Math.floor((Math.max(0, startMs) / 1000) * header.sampleRate)))
        : 0;
    const endFrame =
      endMs !== undefined
        ? Math.max(startFrame, Math.min(totalFrames, Math.ceil((Math.max(0, endMs) / 1000) * header.sampleRate)))
        : totalFrames;

    const frameCount = endFrame - startFrame;
    if (frameCount <= 0) {
      return { sampleRate: TARGET_SAMPLE_RATE, samples: new Float32Array(0), durationMs: header.durationMs };
    }

    const byteCount = frameCount * bytesPerFrame;
    if (byteCount > MAX_WAV_SLICE_BYTES) {
      throw new Error(`WAV_SLICE_TOO_LARGE: requested ${byteCount} bytes exceeds ${MAX_WAV_SLICE_BYTES} byte limit.`);
    }
    const rawBuf = Buffer.allocUnsafe(byteCount);
    const readPos = header.dataOffset + startFrame * bytesPerFrame;
    let totalRead = 0;
    while (totalRead < byteCount) {
      const n = readSync(fd, rawBuf, totalRead, byteCount - totalRead, readPos + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const actualFrames = Math.floor(totalRead / bytesPerFrame);
    const mono = new Float32Array(actualFrames);
    const scale = 1 / 32768;
    if (header.channels === 1) {
      for (let i = 0; i < actualFrames; i += 1) {
        mono[i] = rawBuf.readInt16LE(i * 2) * scale;
      }
    } else {
      for (let i = 0; i < actualFrames; i += 1) {
        let sum = 0;
        const base = i * bytesPerFrame;
        for (let ch = 0; ch < header.channels; ch += 1) {
          sum += rawBuf.readInt16LE(base + ch * 2);
        }
        mono[i] = (sum / header.channels) * scale;
      }
    }

    const resampled = linearResampleMono(mono, header.sampleRate, TARGET_SAMPLE_RATE);
    return {
      sampleRate: TARGET_SAMPLE_RATE,
      samples: resampled,
      durationMs: header.durationMs,
    };
  } finally {
    closeSync(fd);
  }
}

const parentPort = (
  process as NodeJS.Process & {
    parentPort?: {
      on(event: 'message', listener: (ev: { data: WorkerRequest }) => void): void;
      postMessage(msg: unknown): void;
    };
  }
).parentPort;

if (parentPort) {
  const sherpaCfg = buildUtilityProcessAsrConfig(cpus().length);
  const sherpa = loadSherpaOrNull();

  let cachedRecognizerKey = '';
  let cachedRecognizer: OfflineRecognizerLike | null = null;
  let cachedExtractorKey = '';
  let cachedExtractor: SpeakerEmbeddingExtractorLike | null = null;
  let cachedDiarizerKey = '';
  let cachedDiarizer: OfflineSpeakerDiarizationLike | null = null;

  const getRecognizer = (
    modelPath: string,
    tokensPath: string,
    language: string,
    useItn: boolean,
    numThreads: number,
  ): OfflineRecognizerLike => {
    if (!sherpa?.OfflineRecognizer) {
      throw new Error('LOCAL_ENGINE_NOT_INSTALLED: OfflineRecognizer unavailable');
    }
    const key = `${modelPath}|${tokensPath}|${language}|${useItn ? 1 : 0}|${numThreads}`;
    if (cachedRecognizer && cachedRecognizerKey === key) return cachedRecognizer;
    cachedRecognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: TARGET_SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: modelPath,
          language: language || 'auto',
          useInverseTextNormalization: useItn ? 1 : 0,
        },
        tokens: tokensPath,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
    });
    cachedRecognizerKey = key;
    return cachedRecognizer;
  };

  const getExtractor = (
    camppModelPath: string,
    numThreads: number,
  ): SpeakerEmbeddingExtractorLike => {
    if (!sherpa?.SpeakerEmbeddingExtractor) {
      throw new Error('LOCAL_ENGINE_NOT_INSTALLED: SpeakerEmbeddingExtractor unavailable');
    }
    const key = `${camppModelPath}|${numThreads}`;
    if (cachedExtractor && cachedExtractorKey === key) return cachedExtractor;
    cachedExtractor = new sherpa.SpeakerEmbeddingExtractor({
      model: camppModelPath,
      numThreads,
      provider: 'cpu',
      debug: 0,
    });
    cachedExtractorKey = key;
    return cachedExtractor;
  };

  const getDiarizer = (
    pyannoteModelPath: string,
    camppModelPath: string,
    numThreads: number,
    threshold: number,
    numClusters: number,
    minDurationOn: number,
    minDurationOff: number,
  ): OfflineSpeakerDiarizationLike => {
    if (!sherpa?.OfflineSpeakerDiarization) {
      throw new Error('LOCAL_ENGINE_NOT_INSTALLED: OfflineSpeakerDiarization unavailable');
    }
    const resolvedClusters = numClusters > 0 ? Math.round(numClusters) : -1;
    const key = `${pyannoteModelPath}|${camppModelPath}|${numThreads}|${threshold}|${resolvedClusters}|${minDurationOn}|${minDurationOff}`;
    if (cachedDiarizer && cachedDiarizerKey === key) return cachedDiarizer;
    cachedDiarizer = new sherpa.OfflineSpeakerDiarization({
      segmentation: {
        pyannote: { model: pyannoteModelPath },
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
      embedding: {
        model: camppModelPath,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
      clustering: {
        numClusters: resolvedClusters,
        threshold,
      },
      minDurationOn,
      minDurationOff,
    });
    cachedDiarizerKey = key;
    return cachedDiarizer;
  };

  parentPort.on('message', (ev) => {
    const req = ev.data;
    if (!req || typeof req !== 'object') return;

    if (req.type === 'shutdown') {
      process.exit(0);
    }

    if (req.type === 'ping') {
      parentPort.postMessage({
        reqId: req.reqId,
        type: sherpa ? 'pong' : 'error',
        code: sherpa ? undefined : 'LOCAL_ENGINE_NOT_INSTALLED',
        message: sherpa
          ? `ready (threads=${sherpaCfg.maxOnnxThreads})`
          : '当前版本未内置本地语音推理引擎（sherpa-onnx-node），请使用云端模式。',
      });
      return;
    }

    if (!sherpa) {
      parentPort.postMessage({
        reqId: req.reqId,
        type: 'error',
        code: 'LOCAL_ENGINE_NOT_INSTALLED',
        message: '当前版本未内置本地语音推理引擎（sherpa-onnx-node），请安装依赖或切换云端模式。',
      });
      return;
    }

    try {
      if (req.type === 'run_sensevoice_batch') {
        const numThreads = Math.max(1, Math.min(8, req.numThreads ?? sherpaCfg.maxOnnxThreads));
        const recognizer = getRecognizer(
          req.modelPath,
          req.tokensPath,
          req.language ?? 'auto',
          req.useItn !== false,
          numThreads,
        );
        const total = req.tasks.length;
        const results: Array<{ chunkId: string; rawText: string; cleanedText: string }> = [];

        const defaultPadMs = Math.max(0, req.paddingMs ?? 0);
        for (let i = 0; i < total; i += 1) {
          const task = req.tasks[i];
          const padStartMs = Math.max(0, task.padStartMs ?? defaultPadMs);
          const padEndMs = Math.max(0, task.padEndMs ?? defaultPadMs);
          const sliceStartMs = Math.max(0, task.startMs - padStartMs);
          const sliceEndMs = task.endMs + padEndMs;
          const { sampleRate, samples } = readWavSliceFloat32(
            task.wavPath,
            sliceStartMs,
            sliceEndMs,
          );
          let rawText = '';
          if (samples.length >= 160) {
            const stream = recognizer.createStream();
            stream.acceptWaveform({ sampleRate, samples });
            recognizer.decode(stream);
            const result = recognizer.getResult(stream);
            rawText = typeof result?.text === 'string' ? result.text : '';
          }
          const cleaned = cleanSenseVoiceOutput(rawText);
          const cleanedText = cleaned.droppedAsNonSpeech ? '' : cleaned.text;
          results.push({ chunkId: task.chunkId, rawText, cleanedText });
          parentPort.postMessage({
            reqId: req.reqId,
            type: 'sensevoice_item',
            chunkId: task.chunkId,
            index: i + 1,
            total,
            rawText,
            cleanedText,
          });
        }

        parentPort.postMessage({
          reqId: req.reqId,
          type: 'done',
          results,
        });
        return;
      }

      if (req.type === 'extract_campp_embeddings') {
        const numThreads = Math.max(1, Math.min(8, req.numThreads ?? sherpaCfg.maxOnnxThreads));
        const extractor = getExtractor(req.camppModelPath, numThreads);
        const total = req.segments.length;
        const embeddings: Array<{ index: number; embedding: number[] | null }> = [];

        for (let i = 0; i < total; i += 1) {
          const seg = req.segments[i];
          const durMs = Math.max(0, seg.endMs - seg.startMs);
          let embedding: number[] | null = null;
          if (durMs >= 250) {
            const { sampleRate, samples } = readWavSliceFloat32(req.wavPath, seg.startMs, seg.endMs);
            if (samples.length >= 4_000) {
              const stream = extractor.createStream();
              stream.acceptWaveform({ sampleRate, samples });
              stream.inputFinished();
              if (extractor.isReady(stream)) {
                // CRITICAL: pass enableExternalBuffer = false to prevent V8 Memory Cage crashes.
                const rawVec = extractor.compute(stream, false);
                if (rawVec && rawVec.length > 0) {
                  embedding = Array.from(rawVec);
                }
              }
            }
          }
          embeddings.push({ index: seg.index, embedding });
          if (total > 0 && ((i + 1) % 5 === 0 || i + 1 === total)) {
            parentPort.postMessage({
              reqId: req.reqId,
              type: 'progress',
              done: i + 1,
              total,
            });
          }
        }

        parentPort.postMessage({
          reqId: req.reqId,
          type: 'done',
          embeddings,
        });
        return;
      }

      if (req.type === 'run_pyannote_diarize') {
        const numThreads = Math.max(1, Math.min(8, req.numThreads ?? sherpaCfg.maxOnnxThreads));
        const fd = openSync(req.wavPath, 'r');
        let durationMs = 0;
        try {
          durationMs = parseWavHeader(fd).durationMs;
        } finally {
          closeSync(fd);
        }
        if (durationMs > MAX_PYANNOTE_DURATION_MS) {
          parentPort.postMessage({
            reqId: req.reqId,
            type: 'error',
            code: 'AUDIO_TOO_LONG_FOR_PYANNOTE',
            message: 'Audio exceeds 3 hours; falling back to chunked VAD + CAM++.',
          });
          return;
        }

        const { samples } = readWavSliceFloat32(req.wavPath);
        if (samples.length < 4_000) {
          parentPort.postMessage({
            reqId: req.reqId,
            type: 'done',
            segments: [],
          });
          return;
        }

        const numClusters =
          typeof req.numClusters === 'number' && req.numClusters > 0
            ? Math.round(req.numClusters)
            : -1;
        const diarizer = getDiarizer(
          req.pyannoteModelPath,
          req.camppModelPath,
          numThreads,
          req.threshold ?? 0.85,
          numClusters,
          req.minDurationOn ?? 0.5,
          req.minDurationOff ?? 0.5,
        );
        const rawSegments = diarizer.process(samples);
        const segments = rawSegments.map((s) => ({
          startMs: Math.max(0, Math.round(s.start * 1000)),
          endMs: Math.max(0, Math.round(s.end * 1000)),
          speakerIndex: s.speaker,
        }));
        parentPort.postMessage({
          reqId: req.reqId,
          type: 'done',
          segments,
        });
        return;
      }

      if (req.type === 'run_silero_vad') {
        if (!sherpa.Vad) {
          throw new Error('LOCAL_ENGINE_NOT_INSTALLED: Vad unavailable');
        }
        const numThreads = Math.max(1, Math.min(2, req.numThreads ?? 2));
        const { samples } = readWavSliceFloat32(req.wavPath);
        const windowSize = 512;
        if (samples.length < windowSize) {
          parentPort.postMessage({
            reqId: req.reqId,
            type: 'done',
            vadSegments: [],
          });
          return;
        }
        const vad = new sherpa.Vad(
          {
            sileroVad: {
              model: req.sileroVadModelPath,
              threshold: req.threshold ?? 0.2,
              minSilenceDuration: req.minSilenceDuration ?? 0.35,
              minSpeechDuration: req.minSpeechDuration ?? 0.2,
              maxSpeechDuration: req.maxSpeechDuration ?? 15,
              windowSize,
            },
            sampleRate: TARGET_SAMPLE_RATE,
            numThreads,
            provider: 'cpu',
            debug: 0,
          },
          60,
        );
        const vadSegments: Array<{ startMs: number; endMs: number }> = [];
        const drain = (): void => {
          while (!vad.isEmpty()) {
            // CRITICAL: pass enableExternalBuffer = false to prevent V8 Memory Cage crashes.
            const seg = vad.front(false);
            const startMs = Math.max(0, Math.round((seg.start / TARGET_SAMPLE_RATE) * 1000));
            const endMs = Math.max(
              startMs,
              Math.round(((seg.start + seg.samples.length) / TARGET_SAMPLE_RATE) * 1000),
            );
            if (endMs - startMs >= 200) {
              vadSegments.push({ startMs, endMs });
            }
            vad.pop();
          }
        };
        for (let i = 0; i + windowSize <= samples.length; i += windowSize) {
          vad.acceptWaveform(samples.subarray(i, i + windowSize));
          drain();
        }
        vad.flush();
        drain();
        parentPort.postMessage({
          reqId: req.reqId,
          type: 'done',
          vadSegments,
        });
        return;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      parentPort.postMessage({
        reqId: req.reqId,
        type: 'error',
        code: 'LOCAL_INFERENCE_FAILED',
        message,
      });
    }
  });
}
