import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AsrModelDownloadProgressEvent, LocalModelPack } from '../src/shared/types/asr';
import { extractZipSafely, ModelDownloader } from '../src/main/asr/model-downloader';
import { LOCAL_MODEL_PACKS } from '../src/shared/presets/local-models';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeMockPacks(
  overrides: Partial<Record<LocalModelPack['id'], { sha256: string; companionSha256?: Record<string, string> }>>,
): LocalModelPack[] {
  return LOCAL_MODEL_PACKS.map((p) => {
    const ov = overrides[p.id];
    if (!ov) return p;
    return {
      ...p,
      sha256: ov.sha256,
      companionFiles: p.companionFiles?.map((c) => ({
        ...c,
        sha256: ov.companionSha256?.[c.filename] ?? c.sha256,
      })),
    };
  });
}

function buildMinimalZipWithSymlink(linkName: string, targetPath: string): Buffer {
  const nameBuf = Buffer.from(linkName, 'utf8');
  const dataBuf = Buffer.from(targetPath, 'utf8');

  // Local file header (30 bytes + name + data)
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0); // signature
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(0, 8); // stored (no compression)
  localHeader.writeUInt16LE(0, 10); // mod time
  localHeader.writeUInt16LE(0, 12); // mod date
  localHeader.writeUInt32LE(0, 14); // crc32 (unused by unzip -Z -l)
  localHeader.writeUInt32LE(dataBuf.length, 18); // compressed size
  localHeader.writeUInt32LE(dataBuf.length, 22); // uncompressed size
  localHeader.writeUInt16LE(nameBuf.length, 26); // file name len
  localHeader.writeUInt16LE(0, 28); // extra len
  nameBuf.copy(localHeader, 30);

  // Central directory header (46 bytes + name) with Unix symlink mode 0o120777
  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0); // signature
  centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3)
  centralHeader.writeUInt16LE(20, 6); // version needed
  centralHeader.writeUInt16LE(0, 8); // flags
  centralHeader.writeUInt16LE(0, 10); // stored
  centralHeader.writeUInt16LE(0, 12); // mod time
  centralHeader.writeUInt16LE(0, 14); // mod date
  centralHeader.writeUInt32LE(0, 16); // crc32
  centralHeader.writeUInt32LE(dataBuf.length, 20); // compressed size
  centralHeader.writeUInt32LE(dataBuf.length, 24); // uncompressed size
  centralHeader.writeUInt16LE(nameBuf.length, 28); // name len
  centralHeader.writeUInt16LE(0, 30); // extra len
  centralHeader.writeUInt16LE(0, 32); // comment len
  centralHeader.writeUInt16LE(0, 34); // disk number start
  centralHeader.writeUInt16LE(0, 36); // internal attrs
  centralHeader.writeUInt32LE((0o120777 << 16) >>> 0, 38); // Unix symlink mode bits
  centralHeader.writeUInt32LE(0, 42); // relative offset of local header
  nameBuf.copy(centralHeader, 46);

  const cdOffset = localHeader.length + dataBuf.length;
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0); // EOCD signature
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(1, 8); // entries on disk
  endRecord.writeUInt16LE(1, 10); // total entries
  endRecord.writeUInt32LE(centralHeader.length, 12); // CD size
  endRecord.writeUInt32LE(cdOffset, 16); // CD offset
  endRecord.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([localHeader, dataBuf, centralHeader, endRecord]);
}

async function waitForEvent(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for downloader state after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('ModelDownloader', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('exposes bundled silero_vad & 3 downloadable packs without .tar.bz2 and pins SHA-256 digests', () => {
    expect(LOCAL_MODEL_PACKS).toHaveLength(4);
    for (const p of LOCAL_MODEL_PACKS) {
      expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const companion of p.companionFiles ?? []) {
        expect(companion.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      for (const url of Object.values(p.mirrors)) {
        expect(url?.toLowerCase().endsWith('.tar.bz2')).toBe(false);
      }
    }
  });

  it('rejects download when 2.5x disk space check fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-disk-'));
    tempDirs.push(dir);
    const events: AsrModelDownloadProgressEvent[] = [];
    const downloader = new ModelDownloader({
      modelsRoot: dir,
      checkDiskSpace: async () => false,
      onProgress: (ev) => events.push(ev),
    });

    const res = await downloader.downloadModel('campp_speaker_sv');
    expect(res.started).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(events[0]?.status).toBe('error');
    expect(events[0]?.errorMessage).toContain('磁盘');
  });

  it('resumes raw model via Range, verifies SHA-256, and blocks non-HTTPS redirect SSRF', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-range-'));
    tempDirs.push(dir);
    const payload = Buffer.from('mock-onnx-weights-payload-1234567890');
    const sha = createHash('sha256').update(payload).digest('hex');

    // Pre-seed partial .part file to verify Range resume header
    const staging = join(dir, '.staging');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'campp_speaker_sv.part'), payload.subarray(0, 10));

    let sawRange = false;
    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes('modelscope')) {
        // Redirect to blocked metadata SSRF -> must be rejected and fail over to hf-mirror
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest' },
        });
      }
      const hdrs = init?.headers as Record<string, string>;
      if (hdrs?.Range === 'bytes=10-') sawRange = true;
      const body = payload.subarray(10);
      return new Response(body, {
        status: 206,
        headers: { 'Content-Length': String(body.length), ETag: '"v1"' },
      });
    };

    const events: AsrModelDownloadProgressEvent[] = [];
    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({ campp_speaker_sv: { sha256: sha } }),
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
      onProgress: (ev) => events.push(ev),
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await new Promise((r) => setTimeout(r, 80));

    expect(sawRange).toBe(true);
    const finalMeta = join(dir, 'campp_speaker_sv', 'installed.json');
    expect(existsSync(finalMeta)).toBe(true);
    const parsed = JSON.parse(readFileSync(finalMeta, 'utf8')) as { sha256: string; mirrorUsed: string };
    expect(parsed.sha256).toBe(sha);
    expect(parsed.mirrorUsed).toBe('hf_mirror');
    expect(downloader.isModelInstalled('campp_speaker_sv')).toBe(true);
    expect(downloader.deleteModel('campp_speaker_sv')).toEqual({ deleted: true });
    expect(downloader.isModelInstalled('campp_speaker_sv')).toBe(false);
  });

  it('installs raw .onnx mirrors and companion tokens.txt cleanly for sensevoice_small_int8', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-raw-onnx-'));
    tempDirs.push(dir);
    const onnxPayload = Buffer.from('ONNX-RAW-BINARY-WEIGHTS-NOT-A-ZIP');
    const tokensPayload = Buffer.from('<blk> 0\n你 1\n好 2\n');
    const requestedUrls: string[] = [];

    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      const body = u.endsWith('tokens.txt') ? tokensPayload : onnxPayload;
      return new Response(body, {
        status: 200,
        headers: { 'Content-Length': String(body.length) },
      });
    };

    const events: AsrModelDownloadProgressEvent[] = [];
    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({
        sensevoice_small_int8: {
          sha256: sha256Hex(onnxPayload),
          companionSha256: { 'tokens.txt': sha256Hex(tokensPayload) },
        },
      }),
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
      onProgress: (ev) => events.push(ev),
    });

    await downloader.downloadModel('sensevoice_small_int8', 'modelscope');
    await new Promise((r) => setTimeout(r, 100));

    expect(requestedUrls.some((u) => u.endsWith('model.int8.onnx'))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('tokens.txt'))).toBe(true);
    expect(downloader.isModelInstalled('sensevoice_small_int8')).toBe(true);
    const svPaths = downloader.resolveSenseVoicePaths();
    expect(svPaths).not.toBeNull();
    expect(svPaths!.modelPath.endsWith('model.int8.onnx')).toBe(true);
    expect(svPaths!.tokensPath.endsWith('tokens.txt')).toBe(true);
    expect(events.some((e) => e.status === 'installed')).toBe(true);
    expect(events.some((e) => e.status === 'error')).toBe(false);

    // Removing tokens.txt must mark the pack as incomplete/corrupted instead of ready.
    rmSync(svPaths!.tokensPath, { force: true });
    expect(downloader.isModelInstalled('sensevoice_small_int8')).toBe(false);
    expect(downloader.resolveSenseVoicePaths()).toBeNull();
    const status = downloader
      .listLocalModelStatuses()
      .find((s) => s.pack.id === 'sensevoice_small_int8');
    expect(status?.status).toBe('corrupted');
  });

  it('resolves CAM++ and Pyannote paths after installation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-diarize-'));
    tempDirs.push(dir);
    const payload = Buffer.from('mock-diarize-weights');

    const mockFetch: typeof fetch = async () =>
      new Response(payload, {
        status: 200,
        headers: { 'Content-Length': String(payload.length) },
      });

    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({
        campp_speaker_sv: { sha256: sha256Hex(payload) },
        pyannote_seg_3: { sha256: sha256Hex(payload) },
      }),
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await downloader.downloadModel('pyannote_seg_3', 'modelscope');
    await new Promise((r) => setTimeout(r, 100));

    expect(downloader.resolveCamppPath()).toContain('3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx');
    expect(downloader.resolvePyannotePath()).toContain('model.int8.onnx');
  });

  it('records verifiedSha256=false when pack declares empty sha256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-unverified-'));
    tempDirs.push(dir);
    const payload = Buffer.from('unsigned-mirror-weights');
    const sha = createHash('sha256').update(payload).digest('hex');

    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({ campp_speaker_sv: { sha256: '' } }),
      fetchFn: async () =>
        new Response(payload, {
          status: 200,
          headers: { 'Content-Length': String(payload.length) },
        }),
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await waitForEvent(() => existsSync(join(dir, 'campp_speaker_sv', 'installed.json')));

    const meta = JSON.parse(
      readFileSync(join(dir, 'campp_speaker_sv', 'installed.json'), 'utf8'),
    ) as { sha256: string; verifiedSha256: boolean };
    expect(meta.sha256).toBe(sha);
    expect(meta.verifiedSha256).toBe(false);
    const status = downloader
      .listLocalModelStatuses()
      .find((s) => s.pack.id === 'campp_speaker_sv');
    expect(status?.verifiedSha256).toBe(false);
  });

  it('resets offset and refuses to concatenate corrupted .part bytes across mirrors even if Mirror 2 returns 206', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-cross-mirror-'));
    tempDirs.push(dir);
    const m2Payload = Buffer.from('CLEAN-MIRROR-TWO-FULL-ONNX-WEIGHTS');
    const seenMirror2Range: Array<string | undefined> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes('modelscope')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('CORRUPT-M1-PREFIX-'));
          },
          pull() {
            throw new Error('simulated mirror 1 disconnect');
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Length': '999', ETag: '"m1"' },
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenMirror2Range.push(headers.Range);
      // Even if Mirror 2 responds 206, existingOffset was reset so file must be truncated/overwritten cleanly.
      return new Response(m2Payload, {
        status: 206,
        headers: { 'Content-Length': String(m2Payload.length), ETag: '"m2"' },
      });
    };

    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({ campp_speaker_sv: { sha256: sha256Hex(m2Payload) } }),
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await waitForEvent(() => existsSync(join(dir, 'campp_speaker_sv', 'installed.json')));

    expect(seenMirror2Range).toEqual([undefined]);
    const installedPath = downloader.resolveCamppPath()!;
    expect(readFileSync(installedPath)).toEqual(m2Payload);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects zip archives containing symlink entries',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-symlink-zip-'));
      tempDirs.push(dir);
      const zipPath = join(dir, 'evil-symlink.zip');
      const extractDir = join(dir, 'out');
      mkdirSync(extractDir, { recursive: true });
      writeFileSync(zipPath, buildMinimalZipWithSymlink('model.int8.onnx', '/etc/passwd'));

      await expect(extractZipSafely(zipPath, extractDir)).rejects.toThrow(/Symlink entry blocked/i);
    },
  );

  it('treats all 4 packs as bundledInInstaller, prefers bundledModelsRoot with verifiedSha256=true when pinned, and still rejects downloading silero_vad', async () => {
    expect(LOCAL_MODEL_PACKS.every((p) => p.bundledInInstaller === true)).toBe(true);

    const modelsRoot = mkdtempSync(join(tmpdir(), 'meetmind-dl-user-models-'));
    const bundledRoot = mkdtempSync(join(tmpdir(), 'meetmind-dl-bundled-'));
    tempDirs.push(modelsRoot, bundledRoot);

    const svDir = join(bundledRoot, 'sensevoice_small_int8');
    const pyDir = join(bundledRoot, 'pyannote_seg_3');
    const camDir = join(bundledRoot, 'campp_speaker_sv');
    mkdirSync(svDir, { recursive: true });
    mkdirSync(pyDir, { recursive: true });
    mkdirSync(camDir, { recursive: true });

    const bundledVad = join(bundledRoot, 'silero_vad.onnx');
    const bundledSvModel = join(svDir, 'model.int8.onnx');
    const bundledSvTokens = join(svDir, 'tokens.txt');
    const bundledPy = join(pyDir, 'model.int8.onnx');
    const bundledCampp = join(camDir, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx');

    writeFileSync(bundledVad, 'vad-bytes');
    writeFileSync(bundledSvModel, 'sv-onnx-bytes');
    writeFileSync(bundledSvTokens, '<blk> 0\n');
    writeFileSync(bundledPy, 'pyannote-bytes');
    writeFileSync(bundledCampp, 'campp-bytes');

    const userCamDir = join(modelsRoot, 'campp_speaker_sv');
    mkdirSync(userCamDir, { recursive: true });
    writeFileSync(
      join(userCamDir, '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'),
      'user-copy',
    );
    writeFileSync(
      join(userCamDir, 'installed.json'),
      JSON.stringify({ packId: 'campp_speaker_sv', sha256: 'abc', verifiedSha256: true, bytes: 9 }),
    );

    const downloader = new ModelDownloader({
      modelsRoot,
      bundledModelsRoot: bundledRoot,
      checkDiskSpace: async () => true,
    });

    expect(downloader.resolveSenseVoicePaths()).toEqual({
      modelPath: bundledSvModel,
      tokensPath: bundledSvTokens,
    });
    expect(downloader.resolvePyannotePath()).toBe(bundledPy);
    expect(downloader.resolveCamppPath()).toBe(bundledCampp);

    for (const pack of LOCAL_MODEL_PACKS) {
      expect(downloader.isModelInstalled(pack.id)).toBe(true);
    }

    const statuses = downloader.listLocalModelStatuses();
    expect(statuses).toHaveLength(4);
    for (const st of statuses) {
      expect(st.verifiedSha256).toBe(true);
    }
    expect(statuses.find((s) => s.pack.id === 'silero_vad')?.status).toBe('builtin');
    expect(statuses.find((s) => s.pack.id === 'sensevoice_small_int8')?.status).toBe('installed');
    expect(statuses.find((s) => s.pack.id === 'pyannote_seg_3')?.status).toBe('installed');
    expect(statuses.find((s) => s.pack.id === 'campp_speaker_sv')?.status).toBe('installed');

    await expect(downloader.downloadModel('silero_vad')).rejects.toThrow(/no online mirror/i);
  });

  it('follows HTTPS 302 redirects with presigned query parameters and verifies pinned SHA-256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-presigned-'));
    tempDirs.push(dir);
    const payload = Buffer.from('PRESIGNED-CDN-ONNX-WEIGHTS');
    const expectedSha = sha256Hex(payload);
    const presignedTarget = new URL(
      '/release-assets/campp.onnx?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef',
      'https://' + 'cdn.release.test',
    ).toString();

    let followedPresigned = false;
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u === presignedTarget) {
        followedPresigned = true;
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Length': String(payload.length) },
        });
      }
      return new Response(null, {
        status: 302,
        headers: { location: presignedTarget },
      });
    };

    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({ campp_speaker_sv: { sha256: expectedSha } }),
      fetchFn: mockFetch,
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await waitForEvent(() => existsSync(join(dir, 'campp_speaker_sv', 'installed.json')));

    expect(followedPresigned).toBe(true);
    const meta = JSON.parse(
      readFileSync(join(dir, 'campp_speaker_sv', 'installed.json'), 'utf8'),
    ) as { sha256: string; verifiedSha256: boolean };
    expect(meta.sha256).toBe(expectedSha);
    expect(meta.verifiedSha256).toBe(true);
  });

  it('rejects tampered payload when SHA-256 does not match pinned digest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetmind-dl-tampered-'));
    tempDirs.push(dir);
    const tamperedPayload = Buffer.from('TAMPERED-WEIGHTS');
    const events: AsrModelDownloadProgressEvent[] = [];

    const downloader = new ModelDownloader({
      modelsRoot: dir,
      packs: makeMockPacks({ campp_speaker_sv: { sha256: 'a'.repeat(64) } }),
      fetchFn: async () =>
        new Response(tamperedPayload, {
          status: 200,
          headers: { 'Content-Length': String(tamperedPayload.length) },
        }),
      dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      checkDiskSpace: async () => true,
      onProgress: (ev) => events.push(ev),
    });

    await downloader.downloadModel('campp_speaker_sv', 'modelscope');
    await waitForEvent(() => events.some((e) => e.status === 'error'));

    expect(downloader.isModelInstalled('campp_speaker_sv')).toBe(false);
    expect(events.find((e) => e.status === 'error')?.errorMessage).toContain('SHA-256 校验不匹配');
  });
});
