export const BACKGROUND_TASK_OUTPUT_TAIL_MAX_BYTES = 16 * 1024;

export const BACKGROUND_TASK_OUTPUT_EXTENSION = '.output';

export type BackgroundTaskOutputTailResult =
  | {
      ok: true;
      text: string;
      size: number;
      ageMs: number;
      truncated: boolean;
    }
  | {
      ok: false;
      reason: 'forbidden' | 'not_found' | 'read_failed' | 'unavailable';
    };
