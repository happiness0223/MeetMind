import { z } from 'zod';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type {
  MeetingPipelineState,
  PipelineCancelInput,
  PipelineCancelResult,
  PipelineRetryStageInput,
  PipelineStartInput,
} from '@shared/types/pipeline';
import type { PipelineRunner } from '../pipeline/runner';

export interface PipelineIpcMainLike {
  handle(
    channel: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any, ...args: any[]) => any,
  ): void;
}

const SafeIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

const PipelineStageKeySchema = z.enum([
  'media_finalize',
  'keyframe_extract',
  'diarize_merge',
  'asr',
  'summarize',
]);

const PipelineStartSchema = z.object({
  meetingId: SafeIdSchema,
  mode: z.enum(['full', 'transcribe_only', 'keyframes_only', 'summarize_only']),
  forceRerun: z.boolean().optional(),
  summarizeOptions: z
    .object({
      templateId: z.string().max(128).optional(),
      targetModelRowId: z.string().max(128).nullable().optional(),
      useVision: z.boolean().optional(),
      keyframeIds: z.array(SafeIdSchema).max(64).optional(),
    })
    .optional(),
});

const PipelineRetryStageSchema = z.object({
  meetingId: SafeIdSchema,
  stage: PipelineStageKeySchema,
  cascadeDownstream: z.boolean().optional(),
  resetCheckpoint: z.boolean().optional(),
  stageParams: z.record(z.string(), z.unknown()).optional(),
});

const PipelineCancelSchema = z.object({
  meetingId: SafeIdSchema,
  jobId: SafeIdSchema.optional(),
});

export function registerPipelineIpcHandlers(
  ipcMain: PipelineIpcMainLike,
  runner: PipelineRunner,
): void {
  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_GET_MEETING_STATE,
    (_evt, meetingId: string): MeetingPipelineState => {
      const validId = SafeIdSchema.parse(meetingId);
      return runner.getMeetingState(validId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_START,
    (_evt, rawInput: PipelineStartInput): MeetingPipelineState => {
      const input = PipelineStartSchema.parse(rawInput);
      return runner.startMeetingPipeline(input.meetingId, {
        mode: input.mode,
        forceRerun: input.forceRerun,
        summarizeOptions: input.summarizeOptions as Record<string, unknown> | undefined,
      });
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_RETRY_STAGE,
    (_evt, rawInput: PipelineRetryStageInput): MeetingPipelineState => {
      const input = PipelineRetryStageSchema.parse(rawInput);
      return runner.retryStage(input.meetingId, {
        stage: input.stage,
        cascadeDownstream: input.cascadeDownstream,
        resetCheckpoint: input.resetCheckpoint,
        stageParams: input.stageParams,
      });
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.PIPELINE_CANCEL,
    (_evt, rawInput: PipelineCancelInput): PipelineCancelResult => {
      const input = PipelineCancelSchema.parse(rawInput);
      return runner.cancelMeeting(input.meetingId, input.jobId);
    },
  );
}
