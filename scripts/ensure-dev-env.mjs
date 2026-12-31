#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { get as httpsGet } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const args = new Set(process.argv.slice(2));
const checkOnlyFlag = args.has('--check');
const electronOnly = args.has('--electron-only');
const stageMacosHelperFlag = args.has('--stage-macos-helper');
const ensureFfmpegFlag = args.has('--ensure-ffmpeg');

const FFMPEG_DOWNLOAD_TIMEOUT_MS = 60_000;
const FFMPEG_MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024; // 250 MB

function isFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getElectronPackageDir() {
  try {
    const pkgPath = require.resolve('electron/package.json', { paths: [REPO_ROOT] });
    return dirname(pkgPath);
  } catch {
    return null;
  }
}

function isElectronBinaryInstalled(electronDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8'));
    const versionFile = join(electronDir, 'dist', 'version');
    const pathFile = join(electronDir, 'path.txt');
    if (!isFile(versionFile) || !isFile(pathFile)) {
      return false;
    }
    const installedVersion = readFileSync(versionFile, 'utf8').trim().replace(/^v/, '');
    if (installedVersion !== pkg.version) {
      return false;
    }
    const relExec = readFileSync(pathFile, 'utf8').trim();
    if (!relExec) return false;
    const execPath = process.env.ELECTRON_OVERRIDE_DIST_PATH
      ? join(process.env.ELECTRON_OVERRIDE_DIST_PATH, relExec)
      : join(electronDir, 'dist', relExec);
    return isFile(execPath);
  } catch {
    return false;
  }
}

function ensureElectronInstalled() {
  if (process.env.MEETMIND_SKIP_ELECTRON_INSTALL === '1') {
    return;
  }

  const electronDir = getElectronPackageDir();
  if (!electronDir) {
    console.error('[MeetMind] 未找到 electron 依赖，请先运行 `pnpm install`。');
    process.exit(1);
  }

  if (isElectronBinaryInstalled(electronDir)) {
    return;
  }

  const installScript = join(electronDir, 'install.js');
  if (!isFile(installScript)) {
    console.error(`[MeetMind] 未找到 Electron 安装脚本：${installScript}`);
    process.exit(1);
  }

  console.log('[MeetMind] 检测到 Electron 运行时尚未下载，正在自动拉取二进制文件...');
  if (process.env.ELECTRON_MIRROR) {
    console.log(`[MeetMind] 使用镜像源 ELECTRON_MIRROR=${process.env.ELECTRON_MIRROR}`);
  }

  const result = spawnSync(process.execPath, [installScript], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });

  if (result.status !== 0) {
    console.error('');
    console.error('[MeetMind] Electron 二进制下载失败。如位于中国大陆网络环境，可尝试使用镜像源重试：');
    console.error('  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ pnpm run ensure:env');
    console.error('或直接从官方源重试：');
    console.error('  pnpm run ensure:env');
    process.exit(result.status ?? 1);
  }

  console.log('[MeetMind] Electron 二进制已就绪。');
}

function findExistingMacosHelper() {
  if (process.env.MEETMIND_HELPER_PATH && isFile(resolve(process.env.MEETMIND_HELPER_PATH))) {
    return resolve(process.env.MEETMIND_HELPER_PATH);
  }
  const arch = process.arch;
  const candidates = [
    join(REPO_ROOT, 'native/macos-helper/.build/release/MeetMindHelper'),
    join(REPO_ROOT, 'native/macos-helper/.build/debug/MeetMindHelper'),
    join(REPO_ROOT, `native/macos-helper/.build/${arch}-apple-macosx/release/MeetMindHelper`),
    join(REPO_ROOT, `native/macos-helper/.build/${arch}-apple-macosx/debug/MeetMindHelper`),
  ];
  return candidates.find(isFile) ?? null;
}

function ensureMacosHelperBuilt() {
  if (process.platform !== 'darwin') {
    return;
  }
  if (findExistingMacosHelper()) {
    return;
  }

  const swiftCheck = spawnSync('swift', ['--version'], { stdio: 'ignore' });
  if (swiftCheck.status !== 0) {
    console.warn(
      '[MeetMind] 警告：未检测到 Swift 工具链，跳过 MeetMindHelper 自动编译。请先运行 `xcode-select --install` 后执行 `pnpm build:macos-helper`。',
    );
    return;
  }

  console.log('[MeetMind] 首次启动检测到 macOS 原生采集助手尚未编译，正在自动执行 `swift build`...');
  const build = spawnSync('swift', ['build', '--package-path', 'native/macos-helper'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  });

  if (build.status !== 0) {
    console.warn(
      '[MeetMind] 警告：MeetMindHelper 编译失败，界面仍可启动但录制功能暂不可用。可手动运行 `pnpm build:macos-helper` 查看详细日志。',
    );
    return;
  }

  console.log('[MeetMind] macOS 原生采集助手编译完成。');
}

function stageMacosHelper() {
  if (process.platform !== 'darwin') {
    return;
  }
  const arch = process.arch;
  const candidates = [
    join(REPO_ROOT, 'native/macos-helper/.build/release/MeetMindHelper'),
    join(REPO_ROOT, `native/macos-helper/.build/${arch}-apple-macosx/release/MeetMindHelper`),
  ];
  const builtBinary = candidates.find(isFile);
  if (!builtBinary) {
    console.error('[MeetMind] 未找到 release 版 MeetMindHelper，请先运行 `swift build -c release --package-path native/macos-helper`。');
    process.exit(1);
  }

  const targetDir = join(REPO_ROOT, 'resources', 'bin', `mac-${arch}`);
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(join(REPO_ROOT, 'resources', 'models'), { recursive: true });
  const targetPath = join(targetDir, 'MeetMindHelper');
  // On Apple Silicon, overwriting a signed Mach-O binary in-place reuses the vnode and triggers
  // AMFI SIGKILL (exit 137) from a stale kernel signature cache. Stage via a fresh temp inode.
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(builtBinary, tempPath);
    chmodSync(tempPath, 0o755);
    const entitlementsPath = join(REPO_ROOT, 'build', 'entitlements.helper.mac.plist');
    const signArgs = ['--force', '--sign', '-', '--identifier', 'com.meetmind.desktop'];
    if (isFile(entitlementsPath)) {
      signArgs.push('--entitlements', entitlementsPath);
    }
    signArgs.push(tempPath);
    const signed = spawnSync('codesign', signArgs, { encoding: 'utf8' });
    if (signed.status !== 0) {
      console.warn(
        `[MeetMind] 警告：MeetMindHelper ad-hoc 签名失败：${(signed.stderr ?? '').trim()}`,
      );
    }
    renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
  console.log(`[MeetMind] 已打包原生采集助手到 ${targetPath}`);
}

function getFfmpegTargetInfo() {
  const osPrefix =
    process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform;
  const osDir = `${osPrefix}-${process.arch}`;
  const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const targetDir = join(REPO_ROOT, 'resources', 'bin', osDir);
  return { osDir, binName, targetDir, targetPath: join(targetDir, binName) };
}

function getStagedHelperPath() {
  const osPrefix =
    process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform;
  const binName = process.platform === 'win32' ? 'MeetMindHelper.exe' : 'MeetMindHelper';
  return join(REPO_ROOT, 'resources', 'bin', `${osPrefix}-${process.arch}`, binName);
}

const BUNDLED_MODEL_SPECS = [
  { id: 'silero_vad', files: ['silero_vad.onnx'] },
  {
    id: 'sensevoice_small_int8',
    files: ['sensevoice_small_int8/model.int8.onnx', 'sensevoice_small_int8/tokens.txt'],
  },
  { id: 'pyannote_seg_3', files: ['pyannote_seg_3/model.int8.onnx'] },
  {
    id: 'campp_speaker_sv',
    files: ['campp_speaker_sv/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'],
  },
];

function runReadOnlyEnvCheck() {
  const electronDir = getElectronPackageDir();
  const electronReady = Boolean(electronDir && isElectronBinaryInstalled(electronDir));
  const stagedHelperPath = getStagedHelperPath();
  const stagedHelperPresent = isFile(stagedHelperPath);
  const devHelperPath = process.platform === 'darwin' ? findExistingMacosHelper() : null;
  const { targetPath: ffmpegPath } = getFfmpegTargetInfo();
  const ffmpegPresent = isFile(ffmpegPath);
  const ffmpegCheck = ffmpegPresent ? inspectFfmpegBinary(ffmpegPath) : null;
  const modelsRoot = join(REPO_ROOT, 'resources', 'models');

  console.log('[MeetMind] 环境只读检测 (--check):');
  console.log(`  - Electron 二进制: ${electronReady ? '已就绪' : '未就绪'}`);
  console.log(
    `  - MeetMindHelper (staged): ${stagedHelperPresent ? `已就绪 (${stagedHelperPath})` : `缺失 (${stagedHelperPath})`}`,
  );
  if (process.platform === 'darwin') {
    console.log(
      `  - MeetMindHelper (dev build): ${devHelperPath ? `已就绪 (${devHelperPath})` : '未找到'}`,
    );
  }
  console.log(
    `  - LGPL FFmpeg: ${
      ffmpegPresent
        ? ffmpegCheck?.valid
          ? `已就绪 (${ffmpegPath})`
          : `不合规 (${ffmpegCheck?.reason ?? '校验失败'})`
        : `缺失 (${ffmpegPath})`
    }`,
  );
  console.log('  - 内置离线模型 (resources/models/):');
  for (const spec of BUNDLED_MODEL_SPECS) {
    const missing = spec.files.filter((rel) => !isFile(join(modelsRoot, rel)));
    if (missing.length === 0) {
      console.log(`    - ${spec.id}: 已就绪 (${spec.files.join(', ')})`);
    } else {
      console.log(`    - ${spec.id}: 缺失 (${missing.join(', ')})`);
    }
  }
}

function inspectFfmpegBinary(binPath) {
  const buildconf = spawnSync(binPath, ['-hide_banner', '-buildconf'], { encoding: 'utf8' });
  const encoders = spawnSync(binPath, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  if (buildconf.status !== 0 || encoders.status !== 0) {
    return { valid: false, reason: 'ffmpeg -buildconf / -encoders 执行失败' };
  }
  const confText = `${buildconf.stdout ?? ''}\n${buildconf.stderr ?? ''}`;
  const encText = `${encoders.stdout ?? ''}\n${encoders.stderr ?? ''}`;
  if (/--enable-gpl\b/i.test(confText) || /--enable-nonfree\b/i.test(confText)) {
    return { valid: false, reason: '检测到 --enable-gpl 或 --enable-nonfree，不符合 LGPL 要求' };
  }
  for (const codec of ['libmp3lame', 'libwebp', 'mjpeg']) {
    if (!new RegExp(`\\b${codec}\\b`, 'i').test(encText)) {
      return { valid: false, reason: `缺少必需编码器：${codec}` };
    }
  }
  if (process.platform === 'darwin') {
    const otool = spawnSync('otool', ['-L', binPath], { encoding: 'utf8' });
    if (otool.status === 0 && /\/opt\/homebrew\/|\/usr\/local\//.test(otool.stdout ?? '')) {
      return { valid: false, reason: '检测到 Homebrew /usr/local 动态库依赖，请使用静态 LGPL 构建' };
    }
  }
  return { valid: true };
}

function downloadHttpsToFile(
  url,
  destPath,
  redirectsLeft = 5,
  timeoutMs = FFMPEG_DOWNLOAD_TIMEOUT_MS,
  maxBytes = FFMPEG_MAX_DOWNLOAD_BYTES,
) {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      rejectPromise(new Error(`无效下载地址：${url}`));
      return;
    }
    if (parsed.protocol !== 'https:') {
      rejectPromise(new Error(`出于安全要求仅允许 https: 下载地址，收到：${parsed.protocol}`));
      return;
    }
    let settled = false;
    const failOnce = (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    const req = httpsGet(parsed, (res) => {
      const code = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          failOnce(new Error('下载重定向次数超过上限。'));
          return;
        }
        const nextUrl = new URL(res.headers.location, parsed).toString();
        downloadHttpsToFile(nextUrl, destPath, redirectsLeft - 1, timeoutMs, maxBytes).then(
          resolvePromise,
          failOnce,
        );
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        failOnce(new Error(`下载失败（HTTP ${code}）`));
        return;
      }
      const contentLength = Number(res.headers['content-length'] ?? 0);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        res.resume();
        req.destroy();
        failOnce(new Error(`下载文件体积 (${contentLength} B) 超过上限 (${maxBytes} B)。`));
        return;
      }
      const hash = createHash('sha256');
      const out = createWriteStream(destPath);
      let receivedBytes = 0;
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (receivedBytes > maxBytes) {
          res.destroy();
          out.destroy();
          req.destroy();
          failOnce(new Error(`下载流超出体积上限 (${maxBytes} B)，已中止。`));
          return;
        }
        hash.update(chunk);
      });
      res.on('error', (err) => {
        out.destroy();
        failOnce(err);
      });
      res.pipe(out);
      out.on('finish', () => {
        if (settled) return;
        out.close(() => {
          if (!settled) {
            settled = true;
            resolvePromise(hash.digest('hex'));
          }
        });
      });
      out.on('error', (err) => {
        out.close(() => failOnce(err));
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`下载超时（>${timeoutMs}ms）。`));
    });
    req.on('error', failOnce);
  });
}

async function ensureFfmpeg() {
  const { targetDir, targetPath, osDir, binName } = getFfmpegTargetInfo();
  if (isFile(targetPath)) {
    const check = inspectFfmpegBinary(targetPath);
    if (check.valid) {
      console.log(`[MeetMind] 已就绪 LGPL FFmpeg：${targetPath}`);
      return;
    }
    console.warn(`[MeetMind] 现有 FFmpeg 未通过合规校验（${check.reason}）：${targetPath}`);
  }

  const downloadUrl = process.env.MEETMIND_FFMPEG_URL?.trim();
  const expectedSha256 = process.env.MEETMIND_FFMPEG_SHA256?.trim().toLowerCase();
  if (!downloadUrl) {
    console.warn(`[MeetMind] 未找到预置 LGPL FFmpeg（${targetPath}）。`);
    console.warn(
      '  开发态云端转写可零 FFmpeg 运行；如需本地提取 WebP 关键帧或发布打包，请设置以下环境变量后重跑：',
    );
    console.warn(`    MEETMIND_FFMPEG_URL=https://.../${osDir}-${binName} MEETMIND_FFMPEG_SHA256=<sha256> pnpm run ensure:env -- --ensure-ffmpeg`);
    console.warn(
      '  macOS 最小静态 LGPL 编译参考：--disable-gpl --disable-nonfree --enable-static --disable-shared --enable-libmp3lame --enable-libwebp --enable-libopus --enable-videotoolbox --enable-audiotoolbox',
    );
    return;
  }

  if (process.env.MEETMIND_REQUIRE_FFMPEG_SHA256 === '1' && !expectedSha256) {
    console.error('[MeetMind] MEETMIND_REQUIRE_FFMPEG_SHA256=1 时必须提供 MEETMIND_FFMPEG_SHA256。');
    process.exit(1);
  }
  if (!expectedSha256) {
    console.warn(
      '[MeetMind] 安全警告：未设置 MEETMIND_FFMPEG_SHA256，本次下载将跳过 SHA-256 完整性校验！生产/CI 请同时设置 MEETMIND_FFMPEG_SHA256 与 MEETMIND_REQUIRE_FFMPEG_SHA256=1。',
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    console.log(`[MeetMind] 正在下载 LGPL FFmpeg 到 ${targetPath}...`);
    const actualSha256 = await downloadHttpsToFile(downloadUrl, tempPath);
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 校验失败：期望 ${expectedSha256}，实际 ${actualSha256}`);
    }
    chmodSync(tempPath, 0o755);
    const check = inspectFfmpegBinary(tempPath);
    if (!check.valid) {
      throw new Error(`下载的 FFmpeg 未通过合规校验：${check.reason}`);
    }
    // Atomic rename avoids Apple Silicon AMFI stale vnode signature cache (SIGKILL 137).
    renameSync(tempPath, targetPath);
    console.log(`[MeetMind] LGPL FFmpeg 校验并安装完成：${targetPath}`);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    console.error(`[MeetMind] 安装 LGPL FFmpeg 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (checkOnlyFlag) {
  runReadOnlyEnvCheck();
} else if (stageMacosHelperFlag) {
  stageMacosHelper();
} else if (ensureFfmpegFlag) {
  await ensureFfmpeg();
} else {
  ensureElectronInstalled();
  if (!electronOnly) {
    ensureMacosHelperBuilt();
  }
}
