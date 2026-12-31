#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * electron-builder `afterPack` hook:
 * 1. Ensures executable permissions (0755) on bundled MeetMindHelper and LGPL ffmpeg.
 * 2. Ad-hoc signs MeetMindHelper with minimal helper entitlements (`build/entitlements.helper.mac.plist`).
 * 3. Hard-fails the release build if ffmpeg includes `--enable-gpl`/`--enable-nonfree`,
 *    lacks `libwebp`/`libmp3lame`/`mjpeg`, or links Homebrew/`/usr/local` dylibs on macOS.
 * 4. Checks all 4 bundled local models (5 weight files) and LGPL ffmpeg presence; fails hard when
 *    `MEETMIND_REQUIRE_RELEASE_ASSETS=1`.
 */
const REQUIRED_MODEL_FILES = [
  'silero_vad.onnx',
  'sensevoice_small_int8/model.int8.onnx',
  'sensevoice_small_int8/tokens.txt',
  'pyannote_seg_3/model.int8.onnx',
  'campp_speaker_sv/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
];
const ARCH_NAME_MAP = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

const PLATFORM_OS_DIR_MAP = {
  darwin: 'mac',
  win32: 'win',
  linux: 'linux',
};

export default async function afterPack(context) {
  const { appOutDir, electronPlatformName, arch } = context;
  const archName = ARCH_NAME_MAP[arch] ?? (typeof arch === 'string' ? arch : process.arch);
  const osPrefix = PLATFORM_OS_DIR_MAP[electronPlatformName] ?? electronPlatformName;
  const osDir = `${osPrefix}-${archName}`;
  const requireReleaseAssets = process.env.MEETMIND_REQUIRE_RELEASE_ASSETS === '1';
  const buildVariant = process.env.MEETMIND_BUILD_VARIANT === 'lite' ? 'lite' : 'full';
  const requiredModels =
    buildVariant === 'lite' ? ['silero_vad.onnx'] : REQUIRED_MODEL_FILES;
  const resourcesDir =
    electronPlatformName === 'darwin'
      ? join(appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : join(appOutDir, 'resources');

  const binDir = join(resourcesDir, 'bin', osDir);
  const helperPath = join(binDir, electronPlatformName === 'win32' ? 'MeetMindHelper.exe' : 'MeetMindHelper');
  const ffmpegPath = join(binDir, electronPlatformName === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

  const isFile = (p) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  };

  if (electronPlatformName === 'darwin') {
    for (const bin of [helperPath, ffmpegPath]) {
      if (isFile(bin)) {
        chmodSync(bin, 0o755);
      }
    }
    if (isFile(helperPath)) {
      const entitlementsPath = join(
        context.packager.projectDir,
        'build',
        'entitlements.helper.mac.plist',
      );
      const inspect = spawnSync('codesign', ['-dv', helperPath], { encoding: 'utf8' });
      const signInfo = `${inspect.stdout ?? ''}\n${inspect.stderr ?? ''}`;
      const isDeveloperIdSigned = /Authority=Developer ID Application:/i.test(signInfo);
      if (!isDeveloperIdSigned) {
        const signArgs = ['--force', '--sign', '-', '--identifier', 'com.meetmind.desktop'];
        if (isFile(entitlementsPath)) {
          signArgs.push('--entitlements', entitlementsPath);
        }
        signArgs.push(helperPath);
        const signed = spawnSync('codesign', signArgs, { encoding: 'utf8' });
        if (signed.status !== 0) {
          console.warn(
            `[afterPack] Warning: ad-hoc codesign for MeetMindHelper failed: ${(signed.stderr ?? '').trim()}`,
          );
        }
      }
    }

    const appBundlePath = join(
      appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
    );
    if (existsSync(appBundlePath)) {
      const appEntitlementsPath = join(
        context.packager.projectDir,
        'build',
        'entitlements.mac.plist',
      );
      const inspectApp = spawnSync('codesign', ['-dv', appBundlePath], { encoding: 'utf8' });
      const appSignInfo = `${inspectApp.stdout ?? ''}\n${inspectApp.stderr ?? ''}`;
      const isAppDeveloperIdSigned = /Authority=Developer ID Application:/i.test(appSignInfo);
      if (!isAppDeveloperIdSigned) {
        // Sign the outer app bundle only (no --deep) so Electron helper frameworks remain untouched.
        const appSignArgs = ['--force', '--sign', '-', '--identifier', 'com.meetmind.desktop'];
        if (isFile(appEntitlementsPath)) {
          appSignArgs.push('--entitlements', appEntitlementsPath);
        }
        appSignArgs.push(appBundlePath);
        const signedApp = spawnSync('codesign', appSignArgs, { encoding: 'utf8' });
        if (signedApp.status !== 0) {
          console.warn(
            `[afterPack] Warning: ad-hoc codesign for ${appBundlePath} failed: ${(signedApp.stderr ?? '').trim()}`,
          );
        }
      }
    }
  }

  if (isFile(ffmpegPath)) {
    const buildconf = spawnSync(ffmpegPath, ['-hide_banner', '-buildconf'], { encoding: 'utf8' });
    const encoders = spawnSync(ffmpegPath, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    const confText = `${buildconf.stdout ?? ''}\n${buildconf.stderr ?? ''}`;
    const encText = `${encoders.stdout ?? ''}\n${encoders.stderr ?? ''}`;

    if (/--enable-gpl\b/i.test(confText) || /--enable-nonfree\b/i.test(confText)) {
      throw new Error(`[afterPack] Bundled ffmpeg contains GPL/nonfree flags: ${ffmpegPath}`);
    }
    for (const codec of ['libmp3lame', 'libwebp', 'mjpeg']) {
      if (!new RegExp(`\\b${codec}\\b`, 'i').test(encText)) {
        throw new Error(`[afterPack] Bundled ffmpeg is missing required encoder "${codec}": ${ffmpegPath}`);
      }
    }
    if (electronPlatformName === 'darwin') {
      const otool = spawnSync('otool', ['-L', ffmpegPath], { encoding: 'utf8' });
      if (otool.status === 0 && /\/opt\/homebrew\/|\/usr\/local\//.test(otool.stdout ?? '')) {
        throw new Error(`[afterPack] Bundled ffmpeg dynamically links Homebrew/usr/local: ${ffmpegPath}`);
      }
    }
  } else {
    const msg = `[afterPack] LGPL ffmpeg not found at ${ffmpegPath}`;
    if (requireReleaseAssets) {
      throw new Error(`${msg} (MEETMIND_REQUIRE_RELEASE_ASSETS=1)`);
    }
    console.warn(`${msg}`);
  }

  const modelsDir = join(resourcesDir, 'models');
  const missingModels = [];
  for (const relPath of requiredModels) {
    const modelFilePath = join(modelsDir, relPath);
    if (!isFile(modelFilePath)) {
      missingModels.push(relPath);
    }
  }
  if (missingModels.length > 0) {
    const msg = `[afterPack] Missing bundled model files under ${modelsDir}: ${missingModels.join(', ')}`;
    if (requireReleaseAssets) {
      throw new Error(`${msg} (MEETMIND_REQUIRE_RELEASE_ASSETS=1)`);
    }
    console.warn(msg);
  }
}
