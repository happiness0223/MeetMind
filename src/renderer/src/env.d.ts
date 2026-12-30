import type { MeetMindApi } from '@shared/types/ipc';

declare global {
  interface Window {
    meetmind?: MeetMindApi;
  }
}

export {};
