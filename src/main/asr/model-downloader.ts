import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { open, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import type {
  AsrModelDownloadProgressEvent,
  LocalModelPack,
  LocalModelStatusView,
  ModelDownloadMirror,
} from '@shared/types/asr';
import { findLocalModelPack, LOCAL_MODEL_PACKS } from '@shared/presets/local-models';
import { assertPathInside, validateProviderBaseUrlWithDns, type DnsLookupFn } from '../security/keystore';

const MAX_REDIRECTS = 5;
const ALLOWED_MODEL_EXTS = /\.(onnx|txt|json)$/i;
const MAX_DOWNLOAD_SIZE_MULTIPLIER = 2.5;
const MAX_DOWNLOAD_FLOOR_BYTES = 32 * 1024 * 1024;
const MAX_COMPANION_BYTES = 16 * 1024 * 1024;
const MAX_UNZIP_LIST_BYTES = 512 * 1024;
const MAX_UNZIP_STDERR_BYTES = 64 * 1024;

function execAsyncBounded(
  cmd: string,
  args: string[],
  options: { signal?: AbortSignal; maxStdoutBytes?: number; maxStderrBytes?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const maxStdout = options.maxStdoutBytes ?? MAX_UNZIP_LIST_BYTES;
  const maxStderr = options.maxStderrBytes ?? MAX_UNZIP_STDERR_BYTES;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let overflowed = false;

    const killChild = (): void => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    };

    const onAbort = (): void => {
      killChild();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        killChild();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen + chunk.byteLength > maxStdout) {
        overflowed = true;
        killChild();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutLen += chunk.byteLength;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen + chunk.byteLength <= maxStderr) {
        stderrChunks.push(chunk);
        stderrLen += chunk.byteLength;
      }
    });

    const cleanup = (): void => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    child.on('error', (err) => {
      cleanup();
      rejectPromise(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (overflowed) {
        rejectPromise(new Error(`Command output exceeded ${maxStdout} bytes limit.`));
        return;
      }
      resolvePromise({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function isZipArchiveFile(filePath: string): Promise<boolean> {
  try {
    const fh = await open(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      const { bytesRead } = await fh.read(header, 0, 4, 0);
      if (bytesRead < 4) return false;
      // Local file header PK\x03\x04 or empty archive PK\x05\x06
      return (
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06))
      );
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

export interface ModelDownloaderOptions {
  modelsRoot: string;
  bundledModelsRoot?: string;
  packs?: readonly LocalModelPack[];
  fetchFn?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  onProgress?: (event: AsrModelDownloadProgressEvent) => void;
  progressThrottleMs?: number;
  checkDiskSpace?: (dir: string, requiredBytes: number) => Promise<boolean>;
}

interface DownloadMeta {
  etag?: string | null;
  totalBytes?: number;
  mirrorUsed?: Exclude<ModelDownloadMirror, 'auto'>;
  mirrorUrl?: string;
}

function findFileRecursive(
  rootDir: string,
  predicate: (filename: string) => boolean,
  maxDepth = 3,
): string | null {
  if (!existsSync(rootDir)) return null;
  const walk = (dir: string, depth: number): string | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (
        entry.name.endsWith('.part') ||
        entry.name.endsWith('.extracting') ||
        entry.name === '.manifest.json' ||
        entry.name === 'installed.json'
      ) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isFile() && predicate(entry.name)) {
        return fullPath;
      }
    }
    if (depth >= maxDepth) return null;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== '.staging') {
        const found = walk(join(dir, entry.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(rootDir, 0);
}

function getMirrorOrder(
  mirrors: LocalModelPack['mirrors'],
  preferred: ModelDownloadMirror,
): Array<{ name: Exclude<ModelDownloadMirror, 'auto'>; url: string }> {
  const available: Array<{ name: Exclude<ModelDownloadMirror, 'auto'>; url: string }> = [];
  if (mirrors.modelscope) available.push({ name: 'modelscope', url: mirrors.modelscope });
  if (mirrors.hfMirror) available.push({ name: 'hf_mirror', url: mirrors.hfMirror });
  if (mirrors.githubRelease) available.push({ name: 'github', url: mirrors.githubRelease });

  if (preferred === 'auto') return available;
  return available.sort((a, b) => (a.name === preferred ? -1 : b.name === preferred ? 1 : 0));
}

function assertSafeArchiveEntry(rawEntry: string): string {
  const cleaned = rawEntry.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0') || isAbsolute(cleaned)) {
    throw new Error(`Unsafe archive entry path: ${rawEntry}`);
  }
  const normalized = normalize(cleaned);
  if (normalized.startsWith('..') || normalized.includes('/../') || normalized === '..') {
    throw new Error(`Zip-Slip traversal blocked: ${rawEntry}`);
  }
  return cleaned;
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

async function defaultCheckDiskSpace(dir: string, requiredBytes: number): Promise<boolean> {
  try {
    const fsInfo = await statfs(dir);
    const availableBytes = fsInfo.bavail * fsInfo.bsize;
    return availableBytes >= requiredBytes;
  } catch {
    return true;
  }
}

/**
 * Safe async zip extraction using built-in OS tools (`unzip` on POSIX) with strict
 * pre-flight Zip-Slip, symlink mode-bit, entry-count, and extension allowlist validation.
 * Note: Windows lacks built-in `unzip`; use raw `.onnx` mirrors on Windows or provide PowerShell archive support.
 */
export async function extractZipSafely(
  zipPath: string,
  extractDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform === 'win32') {
    throw new Error(
      'Windows 环境暂不支持自动解压 .zip 模型包（缺少内置 unzip），请切换至 ModelScope / hf-mirror 裸 .onnx 源，或使用 PowerShell Expand-Archive 手动解压后重试。',
    );
  }
  mkdirSync(extractDir, { recursive: true });
  const listRes = await execAsyncBounded('unzip', ['-Z', '-l', '--', zipPath], { signal });
  if (signal?.aborted) {
    throw new Error('USER_CANCELLED');
  }
  if (listRes.status !== 0) {
    throw new Error(`Failed to inspect zip archive: ${listRes.stderr.trim() || 'unzip failed'}`);
  }
  const lines = listRes.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Parse `unzip -Z -l` lines like: `-rw-r--r--  2.0 unx  12345 b- defN 24-Jul-17 12:00 path/to/file`
  const entryPattern = /^([lcbps\-d][rwxsStT\-]{9})\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/;
  const parsedEntries: Array<{ mode: string; size: number; path: string }> = [];
  for (const line of lines) {
    const match = entryPattern.exec(line);
    if (!match) continue;
    parsedEntries.push({
      mode: match[1],
      size: Number(match[2]),
      path: match[3],
    });
  }
  if (parsedEntries.length === 0) {
    throw new Error('Model zip archive contains no parsable entries.');
  }
  if (parsedEntries.length > 64) {
    throw new Error('Zip archive exceeds allowed entry count (possible Zip-Bomb).');
  }

  const safeFiles: string[] = [];
  for (const entry of parsedEntries) {
    if (entry.mode.startsWith('l')) {
      throw new Error(`Symlink entry blocked inside model archive: ${entry.path}`);
    }
    const safe = assertSafeArchiveEntry(entry.path);
    if (safe.endsWith('/') || entry.mode.startsWith('d')) continue;
    if (!ALLOWED_MODEL_EXTS.test(safe) && !/LICENSE|README/i.test(safe)) {
      throw new Error(`Disallowed file inside model archive: ${safe}`);
    }
    assertPathInside(extractDir, safe);
    safeFiles.push(safe);
  }
  if (safeFiles.length === 0) {
    throw new Error('Model zip archive contains no valid weight files.');
  }

  const extractRes = await execAsyncBounded(
    'unzip',
    ['-o', '-q', zipPath, '-d', extractDir, '--', ...safeFiles],
    { signal },
  );
  if (signal?.aborted) {
    throw new Error('USER_CANCELLED');
  }
  if (extractRes.status !== 0) {
    throw new Error(`Failed to extract model archive: ${extractRes.stderr.trim() || 'unzip error'}`);
  }
}

export class ModelDownloader {
  readonly modelsRoot: string;
  private readonly bundledModelsRoot?: string;
  private readonly packs: readonly LocalModelPack[];
  private readonly fetchFn: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly onProgress?: (event: AsrModelDownloadProgressEvent) => void;
  private readonly progressThrottleMs: number;
  private readonly checkDiskSpace: (dir: string, requiredBytes: number) => Promise<boolean>;
  private readonly activeDownloads = new Map<
    LocalModelPack['id'],
    { controller: AbortController; promise: Promise<void> }
  >();
  private readonly lastProgressAt = new Map<LocalModelPack['id'], number>();

  constructor(options: ModelDownloaderOptions) {
    this.modelsRoot = resolve(options.modelsRoot);
    this.bundledModelsRoot = options.bundledModelsRoot;
    this.packs = options.packs ?? LOCAL_MODEL_PACKS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsLookup = options.dnsLookup;
    this.onProgress = options.onProgress;
    this.progressThrottleMs = options.progressThrottleMs ?? 200;
    this.checkDiskSpace = options.checkDiskSpace ?? defaultCheckDiskSpace;
    mkdirSync(this.modelsRoot, { recursive: true });
  }

  private findPack(modelId: LocalModelPack['id']): LocalModelPack | undefined {
    return this.packs.find((p) => p.id === modelId) ?? findLocalModelPack(modelId);
  }

  getModelDir(modelId: LocalModelPack['id']): string {
    return assertPathInside(this.modelsRoot, modelId);
  }

  private resolveBundledSileroVadPath(): string | null {
    if (!this.bundledModelsRoot) return null;
    const bundled = join(this.bundledModelsRoot, 'silero_vad.onnx');
    return existsSync(bundled) ? bundled : null;
  }

  private resolveBundledSenseVoicePaths(): { modelPath: string; tokensPath: string } | null {
    if (!this.bundledModelsRoot) return null;
    const modelPath = join(this.bundledModelsRoot, 'sensevoice_small_int8', 'model.int8.onnx');
    const tokensPath = join(this.bundledModelsRoot, 'sensevoice_small_int8', 'tokens.txt');
    if (existsSync(modelPath) && existsSync(tokensPath)) {
      return { modelPath, tokensPath };
    }
    return null;
  }

  private resolveBundledPyannotePath(): string | null {
    if (!this.bundledModelsRoot) return null;
    const candidates = [
      join(this.bundledModelsRoot, 'pyannote_seg_3', 'model.int8.onnx'),
      join(this.bundledModelsRoot, 'pyannote_seg_3.onnx'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  private resolveBundledCamppPath(): string | null {
    if (!this.bundledModelsRoot) return null;
    const candidates = [
      join(
        this.bundledModelsRoot,
        'campp_speaker_sv',
        '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
      ),
      join(this.bundledModelsRoot, 'campp_speaker_sv.onnx'),
      join(this.bundledModelsRoot, 'campp_speaker_sv', 'model.onnx'),
      join(this.bundledModelsRoot, 'model.onnx'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  private getBundledFiles(modelId: LocalModelPack['id']): string[] | null {
    switch (modelId) {
      case 'silero_vad': {
        const p = this.resolveBundledSileroVadPath();
        return p ? [p] : null;
      }
      case 'sensevoice_small_int8': {
        const p = this.resolveBundledSenseVoicePaths();
        return p ? [p.modelPath, p.tokensPath] : null;
      }
      case 'pyannote_seg_3': {
        const p = this.resolveBundledPyannotePath();
        return p ? [p] : null;
      }
      case 'campp_speaker_sv': {
        const p = this.resolveBundledCamppPath();
        return p ? [p] : null;
      }
    }
  }

  resolveSenseVoicePaths(): { modelPath: string; tokensPath: string } | null {
    const bundled = this.resolveBundledSenseVoicePaths();
    if (bundled) return bundled;
    const dir = this.getModelDir('sensevoice_small_int8');
    if (!existsSync(dir)) return null;
    const modelPath =
      findFileRecursive(dir, (n) => n === 'model.int8.onnx') ??
      findFileRecursive(dir, (n) => n.toLowerCase().endsWith('.onnx'));
    const tokensPath = findFileRecursive(dir, (n) => n === 'tokens.txt');
    if (!modelPath || !tokensPath) return null;
    return { modelPath, tokensPath };
  }

  resolveCamppPath(): string | null {
    const bundled = this.resolveBundledCamppPath();
    if (bundled) return bundled;
    const dir = this.getModelDir('campp_speaker_sv');
    if (!existsSync(dir)) return null;
    return findFileRecursive(dir, (n) => n.toLowerCase().endsWith('.onnx'));
  }

  resolvePyannotePath(): string | null {
    const bundled = this.resolveBundledPyannotePath();
    if (bundled) return bundled;
    const dir = this.getModelDir('pyannote_seg_3');
    if (!existsSync(dir)) return null;
    return (
      findFileRecursive(dir, (n) => n === 'model.int8.onnx') ??
      findFileRecursive(dir, (n) => n.toLowerCase().endsWith('.onnx'))
    );
  }

  resolveSileroVadPath(): string | null {
    const bundled = this.resolveBundledSileroVadPath();
    if (bundled) return bundled;
    const dir = this.getModelDir('silero_vad');
    if (!existsSync(dir)) return null;
    return findFileRecursive(dir, (n) => n.toLowerCase().endsWith('.onnx'));
  }

  private hasRequiredModelFiles(modelId: LocalModelPack['id']): boolean {
    switch (modelId) {
      case 'silero_vad':
        return this.resolveSileroVadPath() !== null;
      case 'sensevoice_small_int8':
        return this.resolveSenseVoicePaths() !== null;
      case 'campp_speaker_sv':
        return this.resolveCamppPath() !== null;
      case 'pyannote_seg_3':
        return this.resolvePyannotePath() !== null;
    }
  }

  private hasOnlineMirrors(pack: LocalModelPack): boolean {
    return Object.values(pack.mirrors).some((url) => typeof url === 'string' && url.length > 0);
  }

  isModelInstalled(modelId: LocalModelPack['id']): boolean {
    const pack = this.findPack(modelId);
    if (!pack) return false;
    if (this.getBundledFiles(modelId) !== null) {
      return true;
    }
    if (!this.hasOnlineMirrors(pack)) {
      return false;
    }
    return (
      existsSync(join(this.getModelDir(modelId), 'installed.json')) &&
      this.hasRequiredModelFiles(modelId)
    );
  }

  listLocalModelStatuses(): LocalModelStatusView[] {
    return this.packs.map((pack): LocalModelStatusView => {
      const bundledFiles = this.getBundledFiles(pack.id);
      const hasMirrors = this.hasOnlineMirrors(pack);
      const expectedSha = pack.sha256.trim().toLowerCase();

      if (bundledFiles) {
        let bytes: number | null = 0;
        for (const file of bundledFiles) {
          try {
            bytes = (bytes ?? 0) + statSync(file).size;
          } catch {
            bytes = null;
            break;
          }
        }
        return {
          pack,
          // Keep `builtin` only for installer-only packs without mirrors (`silero_vad`);
          // bundled packs with mirror fallback report `installed` cleanly without mutating shared types.
          status: hasMirrors ? 'installed' : 'builtin',
          installedBytes: bytes,
          // Honest checksum flag: never claim verified without an expected SHA-256 digest.
          verifiedSha256: expectedSha.length > 0,
          errorMessage: null,
        };
      }

      if (!hasMirrors) {
        return {
          pack,
          status: 'not_installed',
          installedBytes: null,
          verifiedSha256: false,
          errorMessage: `安装包内未找到 ${pack.id}.onnx`,
        };
      }

      if (this.activeDownloads.has(pack.id)) {
        return {
          pack,
          status: 'downloading',
          installedBytes: null,
          verifiedSha256: false,
          errorMessage: null,
        };
      }

      const installedMetaPath = join(this.getModelDir(pack.id), 'installed.json');
      if (existsSync(installedMetaPath)) {
        if (!this.hasRequiredModelFiles(pack.id)) {
          return {
            pack,
            status: 'corrupted',
            installedBytes: null,
            verifiedSha256: false,
            errorMessage:
              pack.id === 'sensevoice_small_int8'
                ? '模型文件不完整（缺少 model.int8.onnx 或 tokens.txt），请删除后重新下载。'
                : '模型权重文件缺失，请删除后重新下载。',
          };
        }
        try {
          const meta = JSON.parse(readFileSync(installedMetaPath, 'utf8')) as {
            bytes?: number;
            sha256?: string;
            verifiedSha256?: boolean;
          };
          const verifiedSha256 =
            typeof meta.verifiedSha256 === 'boolean'
              ? meta.verifiedSha256 && expectedSha.length > 0
              : Boolean(expectedSha && meta.sha256 && meta.sha256.toLowerCase() === expectedSha);
          return {
            pack,
            status: 'installed',
            installedBytes: meta.bytes ?? null,
            verifiedSha256,
            errorMessage: null,
          };
        } catch {
          return {
            pack,
            status: 'corrupted',
            installedBytes: null,
            verifiedSha256: false,
            errorMessage: '模型元数据损坏，请删除后重新下载。',
          };
        }
      }

      return {
        pack,
        status: 'not_installed',
        installedBytes: null,
        verifiedSha256: false,
        errorMessage: null,
      };
    });
  }

  cancelDownload(modelId: LocalModelPack['id']): { cancelled: boolean } {
    const active = this.activeDownloads.get(modelId);
    if (!active) return { cancelled: false };
    active.controller.abort('USER_CANCELLED');
    this.emitProgress({
      modelId,
      status: 'not_installed',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
      mirrorUsed: null,
      errorMessage: '已取消下载',
      updatedAt: Date.now(),
    }, true);
    return { cancelled: true };
  }

  deleteModel(modelId: LocalModelPack['id']): { deleted: boolean } {
    const pack = this.findPack(modelId);
    if (!pack || !this.hasOnlineMirrors(pack)) {
      return { deleted: false };
    }
    this.cancelDownload(modelId);
    const dir = this.getModelDir(modelId);
    if (!existsSync(dir)) {
      return { deleted: false };
    }
    rmSync(dir, { recursive: true, force: true });
    return { deleted: true };
  }

  async downloadModel(
    modelId: LocalModelPack['id'],
    preferredMirror: ModelDownloadMirror = 'auto',
  ): Promise<{ started: boolean }> {
    const pack = this.findPack(modelId);
    if (!pack) {
      throw new Error(`Unknown model pack: ${modelId}`);
    }
    if (!this.hasOnlineMirrors(pack)) {
      throw new Error(`Model ${modelId} is bundled in installer and has no online mirror.`);
    }
    if (this.activeDownloads.has(modelId)) {
      return { started: false };
    }

    const abortController = new AbortController();
    const entry = { controller: abortController, promise: Promise.resolve() };
    entry.promise = this.runDownloadTask(pack, preferredMirror, abortController).finally(() => {
      if (this.activeDownloads.get(modelId)?.controller === abortController) {
        this.activeDownloads.delete(modelId);
      }
    });
    this.activeDownloads.set(modelId, entry);
    return { started: true };
  }

  private async runDownloadTask(
    pack: LocalModelPack,
    preferredMirror: ModelDownloadMirror,
    abortController: AbortController,
  ): Promise<void> {
    const expectedBytes = Math.round(pack.approximateSizeMb * 1024 * 1024);
    const requiredBytes = Math.round(expectedBytes * 2.5);
    const diskOk = await this.checkDiskSpace(this.modelsRoot, requiredBytes);
    if (!diskOk) {
      this.emitProgress(
        {
          modelId: pack.id,
          status: 'error',
          downloadedBytes: 0,
          totalBytes: expectedBytes,
          percent: 0,
          speedBytesPerSec: 0,
          mirrorUsed: null,
          errorMessage: `磁盘剩余空间不足（需至少 ${Math.round(requiredBytes / (1024 * 1024))} MB）。`,
          updatedAt: Date.now(),
        },
        true,
      );
      return;
    }

    const stagingDir = join(this.modelsRoot, '.staging');
    mkdirSync(stagingDir, { recursive: true });
    const partPath = join(stagingDir, `${pack.id}.part`);
    const metaPath = join(stagingDir, `${pack.id}.download.json`);
    const mirrors = getMirrorOrder(pack.mirrors, preferredMirror);

    let lastErr = '下载失败，请检查网络连接。';
    for (const mirror of mirrors) {
      if (abortController.signal.aborted) return;
      let extractDir: string | null = null;
      let downloadedCompleted = false;
      try {
        const maxDownloadBytes = Math.max(
          MAX_DOWNLOAD_FLOOR_BYTES,
          Math.round(expectedBytes * MAX_DOWNLOAD_SIZE_MULTIPLIER),
        );
        const downloaded = await this.downloadFromMirrorWithRange(
          pack,
          mirror.name,
          mirror.url,
          partPath,
          metaPath,
          maxDownloadBytes,
          abortController.signal,
        );
        downloadedCompleted = true;
        extractDir = join(stagingDir, `${pack.id}-extract-${Date.now()}-${randomUUID().slice(0, 8)}`);
        mkdirSync(extractDir, { recursive: true });

        let mirrorPathname = mirror.url;
        try {
          mirrorPathname = new URL(mirror.url).pathname;
        } catch {
          // fallback to raw string
        }
        const shouldUnzip =
          mirrorPathname.toLowerCase().endsWith('.zip') || (await isZipArchiveFile(partPath));
        if (shouldUnzip) {
          this.emitProgress(
            {
              modelId: pack.id,
              status: 'extracting',
              downloadedBytes: downloaded.bytes,
              totalBytes: downloaded.bytes,
              percent: 96,
              speedBytesPerSec: 0,
              mirrorUsed: mirror.name,
              updatedAt: Date.now(),
            },
            true,
          );
          await extractZipSafely(partPath, extractDir, abortController.signal);
        } else {
          const targetName = mirrorPathname.split('/').pop() || `${pack.id}.onnx`;
          const safeName = assertSafeArchiveEntry(targetName);
          await rename(partPath, assertPathInside(extractDir, safeName));
        }

        const companionFiles = pack.companionFiles ?? [];
        const downloadedCompanions: string[] = [];
        let totalInstalledBytes = downloaded.bytes;
        for (const cf of companionFiles) {
          if (abortController.signal.aborted) return;
          const safeFilename = assertSafeArchiveEntry(cf.filename);
          const alreadyPresent = findFileRecursive(
            extractDir,
            (name) => name === safeFilename,
          );
          if (alreadyPresent) {
            downloadedCompanions.push(safeFilename);
            continue;
          }
          const cfBytes = await this.downloadCompanionFile(
            pack.id,
            safeFilename,
            cf.mirrors,
            preferredMirror,
            stagingDir,
            extractDir,
            abortController.signal,
          );
          totalInstalledBytes += cfBytes;
          downloadedCompanions.push(safeFilename);
        }

        this.emitProgress(
          {
            modelId: pack.id,
            status: 'verifying',
            downloadedBytes: totalInstalledBytes,
            totalBytes: totalInstalledBytes,
            percent: 98,
            speedBytesPerSec: 0,
            mirrorUsed: mirror.name,
            updatedAt: Date.now(),
          },
          true,
        );

        // Verify canonical weight SHA-256 post-extraction so raw .onnx and .zip mirrors share one digest.
        const primaryModelPath =
          findFileRecursive(extractDir, (n) => n === 'model.int8.onnx') ??
          findFileRecursive(extractDir, (n) => n.toLowerCase().endsWith('.onnx'));
        if (!primaryModelPath) {
          throw new Error('模型包中未找到有效的 .onnx 权重文件。');
        }
        const actualSha256 = await computeFileSha256(primaryModelPath);
        const expectedSha256 = pack.sha256.trim().toLowerCase();
        const shaVerified = Boolean(expectedSha256);
        if (expectedSha256 && actualSha256.toLowerCase() !== expectedSha256) {
          await unlink(partPath).catch(() => undefined);
          await unlink(metaPath).catch(() => undefined);
          throw new Error(`SHA-256 校验不匹配（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`);
        }
        for (const cf of companionFiles) {
          const expectedCfSha = cf.sha256?.trim().toLowerCase();
          if (!expectedCfSha) continue;
          const safeFilename = assertSafeArchiveEntry(cf.filename);
          const cfPath = findFileRecursive(extractDir, (name) => name === safeFilename);
          if (!cfPath) {
            throw new Error(`模型附加文件 ${safeFilename} 缺失。`);
          }
          const actualCfSha = await computeFileSha256(cfPath);
          if (actualCfSha.toLowerCase() !== expectedCfSha) {
            throw new Error(
              `附加文件 ${safeFilename} SHA-256 校验不匹配（期望 ${expectedCfSha.slice(0, 12)}…，实际 ${actualCfSha.slice(0, 12)}…）`,
            );
          }
        }

        if (abortController.signal.aborted) return;

        await writeFile(
          join(extractDir, 'installed.json'),
          JSON.stringify(
            {
              packId: pack.id,
              sha256: actualSha256,
              verifiedSha256: shaVerified,
              bytes: totalInstalledBytes,
              mirrorUsed: mirror.name,
              companionFiles: downloadedCompanions,
              installedAt: Date.now(),
            },
            null,
            2,
          ),
          'utf8',
        );

        if (abortController.signal.aborted) return;

        // Atomic swap staging -> final
        const finalDir = this.getModelDir(pack.id);
        if (existsSync(finalDir)) {
          const trashDir = join(stagingDir, `${pack.id}-old-${Date.now()}-${randomUUID().slice(0, 8)}`);
          await rename(finalDir, trashDir);
          rmSync(trashDir, { recursive: true, force: true });
        }
        await rename(extractDir, finalDir);
        extractDir = null;
        await unlink(partPath).catch(() => undefined);
        await unlink(metaPath).catch(() => undefined);

        this.emitProgress(
          {
            modelId: pack.id,
            status: 'installed',
            downloadedBytes: totalInstalledBytes,
            totalBytes: totalInstalledBytes,
            percent: 100,
            speedBytesPerSec: 0,
            mirrorUsed: mirror.name,
            updatedAt: Date.now(),
          },
          true,
        );
        return;
      } catch (err) {
        if (downloadedCompleted) {
          await unlink(partPath).catch(() => undefined);
          await unlink(metaPath).catch(() => undefined);
        }
        if (abortController.signal.aborted) return;
        lastErr = err instanceof Error ? err.message : String(err);
      } finally {
        if (extractDir && existsSync(extractDir)) {
          rmSync(extractDir, { recursive: true, force: true });
        }
      }
    }

    this.emitProgress(
      {
        modelId: pack.id,
        status: 'error',
        downloadedBytes: 0,
        totalBytes: expectedBytes,
        percent: 0,
        speedBytesPerSec: 0,
        mirrorUsed: null,
        errorMessage: lastErr,
        updatedAt: Date.now(),
      },
      true,
    );
  }

  private async fetchWithSafeRedirects(
    initialUrl: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Response> {
    let url = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const check = await validateProviderBaseUrlWithDns(url, {
        isLocal: false,
        allowQuery: true,
        dnsLookup: this.dnsLookup,
      });
      if (!check.ok) {
        throw new Error(`镜像地址安全校验未通过：${check.error ?? url}`);
      }
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) {
          throw new Error('模型下载重定向无效或超过上限。');
        }
        url = new URL(loc, url).toString();
        continue;
      }
      return res;
    }
    throw new Error('模型下载重定向超过上限。');
  }

  private async downloadFromMirrorWithRange(
    pack: LocalModelPack,
    mirrorName: Exclude<ModelDownloadMirror, 'auto'>,
    url: string,
    partPath: string,
    metaPath: string,
    maxDownloadBytes: number,
    signal: AbortSignal,
  ): Promise<{ bytes: number }> {
    let existingOffset = 0;
    let savedMeta: DownloadMeta = {};
    if (existsSync(partPath)) {
      try {
        existingOffset = (await stat(partPath)).size;
      } catch {
        existingOffset = 0;
      }
    }
    if (existsSync(metaPath)) {
      try {
        savedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as DownloadMeta;
      } catch {
        savedMeta = {};
      }
    }

    // Never append Range bytes from a different mirror or archive URL onto an existing .part file.
    if (
      (savedMeta.mirrorUsed && savedMeta.mirrorUsed !== mirrorName) ||
      (savedMeta.mirrorUrl && savedMeta.mirrorUrl !== url)
    ) {
      existingOffset = 0;
      savedMeta = {};
    }

    const reqHeaders: Record<string, string> = {};
    if (existingOffset > 0) {
      reqHeaders.Range = `bytes=${existingOffset}-`;
      if (savedMeta.etag) reqHeaders['If-Range'] = savedMeta.etag;
    }

    const res = await this.fetchWithSafeRedirects(url, reqHeaders, signal);
    if (!res.ok && res.status !== 206) {
      throw new Error(`镜像 ${mirrorName} 返回 HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error(`镜像 ${mirrorName} 响应体为空`);
    }

    const isAppend = res.status === 206 && existingOffset > 0;
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    const totalBytes = isAppend
      ? existingOffset + (Number.isFinite(contentLength) ? contentLength : 0)
      : Number.isFinite(contentLength) && contentLength > 0
        ? contentLength
        : Math.round(pack.approximateSizeMb * 1024 * 1024);

    if (totalBytes > maxDownloadBytes) {
      throw new Error(`模型下载体积超过安全上限（${Math.round(maxDownloadBytes / (1024 * 1024))} MB）。`);
    }

    await writeFile(
      metaPath,
      JSON.stringify({
        etag: res.headers.get('etag'),
        totalBytes,
        mirrorUsed: mirrorName,
        mirrorUrl: url,
      }),
      'utf8',
    );

    const fh = await open(partPath, isAppend ? 'a' : 'w');
    const reader = res.body.getReader();
    let downloaded = isAppend ? existingOffset : 0;
    const startTs = Date.now();

    try {
      while (true) {
        if (signal.aborted) throw new Error('USER_CANCELLED');
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (downloaded + value.byteLength > maxDownloadBytes) {
            throw new Error(`模型下载字节超出上限（${Math.round(maxDownloadBytes / (1024 * 1024))} MB）。`);
          }
          await fh.write(value, 0, value.byteLength);
          downloaded += value.byteLength;
          const elapsedSec = Math.max(0.1, (Date.now() - startTs) / 1000);
          const speed = Math.round((downloaded - (isAppend ? existingOffset : 0)) / elapsedSec);
          const pct = totalBytes > 0 ? Math.min(95, Math.round((downloaded / totalBytes) * 95)) : 0;
          this.emitProgress(
            {
              modelId: pack.id,
              status: 'downloading',
              downloadedBytes: downloaded,
              totalBytes,
              percent: pct,
              speedBytesPerSec: Math.max(0, speed),
              mirrorUsed: mirrorName,
              updatedAt: Date.now(),
            },
            false,
          );
        }
      }
      return { bytes: downloaded };
    } finally {
      reader.releaseLock();
      await fh.close().catch(() => undefined);
    }
  }

  private async downloadCompanionFile(
    packId: LocalModelPack['id'],
    safeFilename: string,
    mirrorsConfig: LocalModelPack['mirrors'],
    preferredMirror: ModelDownloadMirror,
    stagingDir: string,
    extractDir: string,
    signal: AbortSignal,
  ): Promise<number> {
    const mirrors = getMirrorOrder(mirrorsConfig, preferredMirror);
    if (mirrors.length === 0) {
      throw new Error(`模型附加文件 ${safeFilename} 缺少可用下载源。`);
    }
    const cfPartPath = join(stagingDir, `${packId}.${safeFilename}.part`);
    let lastErr = `附加文件 ${safeFilename} 下载失败`;
    for (const mirror of mirrors) {
      if (signal.aborted) throw new Error('USER_CANCELLED');
      try {
        const res = await this.fetchWithSafeRedirects(mirror.url, {}, signal);
        if (!res.ok) {
          throw new Error(`镜像 ${mirror.name} 返回 HTTP ${res.status}`);
        }
        if (!res.body) {
          throw new Error(`镜像 ${mirror.name} 响应体为空`);
        }
        const fh = await open(cfPartPath, 'w');
        const reader = res.body.getReader();
        let written = 0;
        try {
          while (true) {
            if (signal.aborted) throw new Error('USER_CANCELLED');
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (written + value.byteLength > MAX_COMPANION_BYTES) {
                throw new Error(`附加文件 ${safeFilename} 超过安全体积上限`);
              }
              await fh.write(value, 0, value.byteLength);
              written += value.byteLength;
            }
          }
        } finally {
          reader.releaseLock();
          await fh.close().catch(() => undefined);
        }
        if (written <= 0) {
          throw new Error(`附加文件 ${safeFilename} 内容为空`);
        }
        await rename(cfPartPath, assertPathInside(extractDir, safeFilename));
        return written;
      } catch (err) {
        await unlink(cfPartPath).catch(() => undefined);
        if (signal.aborted) throw err;
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    throw new Error(`模型附加文件 ${safeFilename} 下载失败：${lastErr}`);
  }

  private emitProgress(event: AsrModelDownloadProgressEvent, force: boolean): void {
    if (!this.onProgress) return;
    const now = Date.now();
    const last = this.lastProgressAt.get(event.modelId) ?? 0;
    if (!force && now - last < this.progressThrottleMs) return;
    this.lastProgressAt.set(event.modelId, now);
    this.onProgress(event);
  }
}
