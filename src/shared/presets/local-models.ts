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
    sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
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
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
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
        sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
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
    sha256: 'd582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d',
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
    sha256: 'e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25',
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
