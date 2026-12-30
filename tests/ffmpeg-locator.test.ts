import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearFfmpegVerificationCache,
  parseFfmpegBuildconf,
  resolveAndVerifyFfmpeg,
  resolveFfmpegBinary,
  verifyFfmpegBinary,
} from '../src/main/pipeline/ffmpeg-locator';

describe('LGPL FFmpeg locator & compliance probe', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearFfmpegVerificationCache();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves env -> packaged -> repo -> dev_path priority and blocks PATH fallback when packaged', () => {
    const root = mkdtempSync(join(tmpdir(), 'meetmind-ffmpeg-'));
    tempDirs.push(root);

    const pathDir = join(root, 'sysbin');
    const repoBinDir = join(root, 'resources', 'bin', 'mac-arm64');
    const pkgBinDir = join(root, 'pkg', 'bin', 'mac-arm64');
    const envBin = join(root, 'custom-ffmpeg');
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(repoBinDir, { recursive: true });
    mkdirSync(pkgBinDir, { recursive: true });
    writeFileSync(join(pathDir, 'ffmpeg'), 'sys');
    writeFileSync(join(repoBinDir, 'ffmpeg'), 'repo');
    writeFileSync(join(pkgBinDir, 'ffmpeg'), 'pkg');
    writeFileSync(envBin, 'env');

    // Packaged mode forbids PATH fallback when no bundled binary exists
    expect(
      resolveFfmpegBinary({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(root, 'empty-pkg'),
        repoRoot: join(root, 'empty-repo'),
        isPackaged: true,
        pathEnv: pathDir,
      }),
    ).toBeNull();

    // Dev mode allows PATH fallback with warning
    const devFallback = resolveFfmpegBinary({
      envPath: '',
      platform: 'darwin',
      arch: 'arm64',
      resourcesPath: join(root, 'empty-pkg'),
      repoRoot: join(root, 'empty-repo'),
      isPackaged: false,
      pathEnv: pathDir,
    });
    expect(devFallback?.source).toBe('dev_path');
    expect(devFallback?.warning).toBeTruthy();

    // Repo overrides PATH
    expect(
      resolveFfmpegBinary({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(root, 'empty-pkg'),
        repoRoot: root,
        isPackaged: false,
        pathEnv: pathDir,
      })?.source,
    ).toBe('repo');

    // Packaged overrides repo
    expect(
      resolveFfmpegBinary({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(root, 'pkg'),
        repoRoot: root,
        isPackaged: true,
        pathEnv: pathDir,
      })?.source,
    ).toBe('packaged');

    // Env overrides everything
    expect(
      resolveFfmpegBinary({
        envPath: envBin,
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: join(root, 'pkg'),
        repoRoot: root,
        isPackaged: true,
        pathEnv: pathDir,
      })?.source,
    ).toBe('env');
  });

  it('rejects GPL/nonfree ffmpeg binaries in packaged mode and accepts LGPL builds', async () => {
    expect(
      parseFfmpegBuildconf('--disable-gpl --enable-libmp3lame', 'libmp3lame libwebp mjpeg'),
    ).toEqual({
      isLgplOnly: true,
      hasLibMp3Lame: true,
      hasLibWebp: true,
      hasMjpeg: true,
    });

    const gplRes = await verifyFfmpegBinary('/fake/ffmpeg', {
      isPackaged: true,
      probeFn: async (args) => {
        if (args.includes('-buildconf')) {
          return { stdout: '--enable-gpl --enable-libx264', stderr: '', code: 0 };
        }
        return { stdout: 'libmp3lame libwebp mjpeg', stderr: '', code: 0 };
      },
    });
    expect(gplRes.ok).toBe(false);
    expect(gplRes.errorCode).toBe('FFMPEG_GPL_REJECTED');

    const lgplRes = await verifyFfmpegBinary('/fake/lgpl-ffmpeg', {
      isPackaged: true,
      probeFn: async (args) => {
        if (args.includes('-buildconf')) {
          return { stdout: '--disable-gpl --disable-nonfree --enable-libmp3lame', stderr: '', code: 0 };
        }
        return { stdout: 'A....D libmp3lame\nV....D libwebp\nVFS..D mjpeg', stderr: '', code: 0 };
      },
    });
    expect(lgplRes.ok).toBe(true);
    expect(lgplRes.isLgplOnly).toBe(true);

    // Dev fallback without libwebp reports hasLibWebp=false while remaining usable for dev JPEG fallback
    expect(
      parseFfmpegBuildconf('--enable-gpl --enable-libmp3lame', 'libmp3lame mjpeg').hasLibWebp,
    ).toBe(false);
    expect(
      await resolveAndVerifyFfmpeg({
        envPath: '',
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: '/nonexistent-pkg',
        repoRoot: '/nonexistent-repo',
        isPackaged: true,
        pathEnv: '/nonexistent-path',
      }),
    ).toBeNull();
  });
});
