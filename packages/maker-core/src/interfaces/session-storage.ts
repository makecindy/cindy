import type { EngineKind, Effort, PermissionMode, WorkspaceKind } from '../types/common.js';

export interface SessionMeta {
  id: string;
  agentKind: EngineKind;
  workDir: string;
  title: string;
  model: string;
  providerId?: string | null;
  workspaceKind?: WorkspaceKind;
  projectDir?: string | null;
  effort?: Effort;
  permissionMode?: PermissionMode;
  fastMode?: boolean | 'ultrafast';
  planMode?: boolean;
  creationSource?: 'scheduler';
  reviewMode?: true;
  hiddenAt?: number | null;
  createdAt: number;
  updatedAt: number;
  sdkSessionId?: string;
  parentSessionId?: string;
  remoteHostId?: string;
  agentDeviceId?: string;
}

export type NativeSessionOwner = Pick<SessionMeta, 'agentKind' | 'providerId' | 'sdkSessionId'>;

export interface SessionStorage {
  create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta>;
  get(id: string): Promise<SessionMeta | null>;
  list(): Promise<SessionMeta[]>;
  update(id: string, patch: Partial<SessionMeta>, expected?: NativeSessionOwner): Promise<SessionMeta>;
  compareAndClearSdkSessionId(id: string, expectedSdkSessionId: string, expected?: NativeSessionOwner): Promise<boolean>;
  delete(id: string): Promise<void>;
}
