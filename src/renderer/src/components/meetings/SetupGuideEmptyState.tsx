import { Mic, Sparkles } from 'lucide-react';
import type { SettingsSection } from '@shared/types/ipc';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';

interface SetupGuideEmptyStateProps {
  variant:
    | 'needs_setup'
    | 'needs_asr'
    | 'ready_to_transcribe'
    | 'ready_to_summarize'
    | 'recording_active';
  detailText?: string | null;
  busy?: boolean;
  onConfigured?: () => void;
  onOpenSettings?: (section: SettingsSection) => void;
  onPrimaryAction?: () => void;
}

export function SetupGuideEmptyState({
  variant,
  detailText,
  busy,
  onOpenSettings,
  onPrimaryAction,
}: SetupGuideEmptyStateProps) {
  switch (variant) {
    case 'needs_setup':
      return (
        <EmptyState
          icon={<Sparkles size={20} />}
          title="尚未配置模型 API"
          description={detailText || '配置一个模型提供商后，即可自动完成语音转写与纪要生成。'}
          actions={
            onOpenSettings ? (
              <Button variant="primary" size="sm" onClick={() => onOpenSettings('models')}>
                配置模型
              </Button>
            ) : undefined
          }
        />
      );

    case 'needs_asr':
      return (
        <EmptyState
          icon={<Mic size={20} />}
          title="纪要模型已就绪，还需配置语音转写 (ASR)"
          description={
            detailText ||
            '当前模型（如 Gemini / DeepSeek）仅用于生成纪要；请前往「设置 → 模型 → 辅助模型」下载本地 SenseVoice + CAM++ 离线模型，或配置硅基流动 / Groq / OpenAI 云端转写接口。'
          }
          actions={
            onOpenSettings ? (
              <Button variant="primary" size="sm" onClick={() => onOpenSettings('models')}>
                配置语音转写
              </Button>
            ) : undefined
          }
        />
      );

    case 'ready_to_transcribe':
      return (
        <EmptyState
          icon={<Mic size={20} />}
          title="准备就绪，可以开始整理"
          description={detailText || '点击「开始整理」，自动生成双轨逐字稿与会议纪要。'}
          actions={
            onPrimaryAction ? (
              <Button variant="primary" size="sm" disabled={busy} onClick={onPrimaryAction}>
                开始整理
              </Button>
            ) : undefined
          }
        />
      );

    case 'ready_to_summarize':
      return (
        <EmptyState
          icon={<Sparkles size={20} />}
          title="逐字稿已就绪"
          description={detailText || '点击生成包含核心结论、章节与待办的结构化纪要。'}
          actions={
            onPrimaryAction ? (
              <Button variant="primary" size="sm" onClick={onPrimaryAction}>
                生成纪要
              </Button>
            ) : undefined
          }
        />
      );

    case 'recording_active':
      return (
        <EmptyState
          icon={<Mic size={20} />}
          title="录制进行中"
          description="停止录制后，将自动整理出逐字稿与会议纪要。"
        />
      );
  }
}
