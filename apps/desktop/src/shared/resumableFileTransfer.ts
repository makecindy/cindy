import type {
  FileConflictPolicy,
  ResumableFileTransferErrorCode,
  ResumableTransferDirection,
  ResumableTransferSource,
  ResumableTransferState,
  ResumableTransferTarget,
} from '@cindy/device-link';

export const RESUMABLE_FILE_TRANSFER_IPC = {
  LIST: 'resumable-file-transfer:list',
  SEND: 'resumable-file-transfer:send',
  PICK_AND_SEND: 'resumable-file-transfer:pick-and-send',
  RECEIVE: 'resumable-file-transfer:receive',
  PAUSE: 'resumable-file-transfer:pause',
  RESUME: 'resumable-file-transfer:resume',
  CANCEL: 'resumable-file-transfer:cancel',
  CLEAR_FINISHED: 'resumable-file-transfer:clear-finished',
  CHANGED: 'resumable-file-transfer:changed',
} as const;

export interface DesktopFileTransferRecord {
  id: string;
  remoteTransferId?: string;
  peerDeviceId: string;
  direction: ResumableTransferDirection;
  fileName: string;
  size: number;
  sha256: string;
  transferredBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  state: ResumableTransferState;
  savedPath?: string;
  errorCode?: ResumableFileTransferErrorCode;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DesktopFileTransferSendRequest {
  peerDeviceId: string;
  localFilePath: string;
  target: ResumableTransferTarget;
  conflictPolicy?: FileConflictPolicy;
}

export interface DesktopFileTransferPickAndSendRequest {
  peerDeviceId: string;
  target: ResumableTransferTarget;
  conflictPolicy?: FileConflictPolicy;
}

export interface DesktopFileTransferReceiveRequest {
  peerDeviceId: string;
  source: ResumableTransferSource;
  localDestDir?: string;
  conflictPolicy?: FileConflictPolicy;
}

export interface ResumableFileTransferBridge {
  list(peerDeviceId?: string): Promise<DesktopFileTransferRecord[]>;
  pickAndSend(req: DesktopFileTransferPickAndSendRequest): Promise<DesktopFileTransferRecord[]>;
  send(req: DesktopFileTransferSendRequest): Promise<DesktopFileTransferRecord>;
  receive(req: DesktopFileTransferReceiveRequest): Promise<DesktopFileTransferRecord>;
  pause(id: string): Promise<boolean>;
  resume(id: string): Promise<boolean>;
  cancel(id: string): Promise<boolean>;
  clearFinished(): Promise<void>;
  onChanged(listener: (records: DesktopFileTransferRecord[]) => void): () => void;
}
