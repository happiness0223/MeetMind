import type { LocalModelPack } from '../types/asr';

/**
 * Local offline speech model registry (pure data weights ONLY: `.onnx`, `.txt`, `.zip`).
 * `.tar.bz2` is strictly disallowed to avoid external native archive dependencies.
 * Mirror priority: ModelScope -> hf-mirror.com -> GitHub Releases.
 */
export const LOCAL_MODEL_PACKS: readonly LocalModelPack[] = [
  {
    id: 'silero_vad',
    name: '语音活动检测（Silero VAD）',
    bundledInInstaller: true,
    archiveFormat: 'raw',
    approximateSizeMb: 2,
    sha256: '',
    mirrors: {},
    license: 'MIT',
    optional: false,
  },
  {
    id: 'sensevoice_small_int8',
    name: '本地离线转写（SenseVoice-Small）',
    bundledInInstaller: true,
    archiveFormat: 'zip',
    approximateSizeMb: 239,
    sha256: '',
    mirrors: {
      modelscope:
        'https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master/model.int8.onnx',
      hfMirror:
        'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
      githubRelease:
        'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.zip',
    },
    companionFiles: [
      {
        filename: 'tokens.txt',
        mirrors: {
          modelscope:
            'https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master/tokens.txt',
          hfMirror:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
        },
      },
    ],
    license: 'Apache-2.0',
    optional: false,
  },
  {
    id: 'pyannote_seg_3',
    name: '说话人分段（Pyannote 3.0）',
    bundledInInstaller: true,
    archiveFormat: 'raw',
    approximateSizeMb: 6,
    sha256: '',
    mirrors: {
      modelscope:
        'https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/master/model.int8.onnx',
      hfMirror:
        'https://hf-mirror.com/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.int8.onnx',
      githubRelease:
        'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.zip',
    },
    license: 'MIT',
    optional: true,
  },
  {
    id: 'campp_speaker_sv',
    name: '说话人声纹识别（CAM++）',
    bundledInInstaller: true,
    archiveFormat: 'raw',
    approximateSizeMb: 28,
    sha256: '',
    mirrors: {
      modelscope:
        'https://www.modelscope.cn/models/csukuangfj/speaker-recongition-models/resolve/master/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
      hfMirror:
        'https://hf-mirror.com/csukuangfj/speaker-recongition-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
      githubRelease:
        'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
    },
    license: 'Apache-2.0',
    optional: true,
  },
] as const;

export function findLocalModelPack(modelId: LocalModelPack['id']): LocalModelPack | undefined {
  return LOCAL_MODEL_PACKS.find((p) => p.id === modelId);
}
