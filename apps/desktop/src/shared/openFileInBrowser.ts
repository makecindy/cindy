import type { IpcErrorCode } from './ipc-errors';

export type BrowserFileOpenErrorCode = Extract<IpcErrorCode, `BROWSER_FILE_${string}`>;

export type BrowserFileOpenResult =
  | { success: true }
  | { success: false; error: string; errorCode: BrowserFileOpenErrorCode };
