import { z } from 'zod';

export const DEVICE_SHARE_SHELL_MAX_SECONDS = 15 * 60;

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,127}$/);
const directory = z.string().trim().min(1).max(4096).refine(value => !value.includes('\0'));
const mode = z.enum(['plan', 'ask', 'bypassPermissions']);

export const deviceSharePolicySchema = z.object({
  directories: z.array(directory).min(1).max(16),
  worktree: z.enum(['optional', 'required', 'disabled']),
  maxPermissionMode: mode,
}).strict();
export type DeviceSharePolicy = z.infer<typeof deviceSharePolicySchema>;
export const deviceSharePrepareSchema = z.object({
  op: z.literal('prepare'), shareId: id, clientId: z.string().uuid(), workingDir: directory,
  projectRoot: directory.optional(), useWorktree: z.boolean(), permissionMode: mode,
}).strict();
export type DeviceSharePrepare = z.infer<typeof deviceSharePrepareSchema>;
export const deviceSharePreparedSchema = z.object({
  workspaceId: z.string().regex(/^[a-f0-9]{64}$/), workingDir: directory,
  platform: z.enum(['win32', 'linux', 'darwin']), projectRoot: directory.optional(),
}).strict();
export type DeviceSharePrepared = z.infer<typeof deviceSharePreparedSchema> & { localDir: string };
export interface DeviceShareView {
  projectContext?: true;
  platform?: 'win32' | 'linux' | 'darwin';
  shareId: string;
  deviceName: string;
  hostDeviceId: string;
  memberId?: string;
  guestSubject?: string;
  expiresAt?: number;
  policy?: DeviceSharePolicy;
  peerId?: string;
  online: boolean;
  running?: number;
}
export type DeviceShareUnread = true | string[];
export interface DeviceShareList<T = DeviceShareView> {
  shares: T[];
  unread?: string[];
}
export interface DeviceShareSnapshot {
  owned: DeviceShareView[];
  received: DeviceShareView[];
  platform: string;
  unread?: { owned?: DeviceShareUnread; received?: DeviceShareUnread };
}
export const deviceShareCommandSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('received') }).strict(),
  deviceSharePrepareSchema,
  z.object({ op: z.literal('create'), policy: deviceSharePolicySchema }).strict(),
  z.object({ op: z.literal('join'), invitation: z.string().trim().min(1).max(16384) }).strict(),
  z.object({ op: z.literal('update'), shareId: id, policy: deviceSharePolicySchema }).strict(),
  z.object({ op: z.literal('revoke'), shareId: id }).strict(),
]);
export type DeviceShareCommand = z.infer<typeof deviceShareCommandSchema>;
export interface DeviceShareApi {
  list(): Promise<DeviceShareSnapshot>;
  received(): Promise<DeviceShareList>;
  create(policy: DeviceSharePolicy): Promise<{ invitation: string }>;
  join(invitation: string): Promise<void>;
  update(shareId: string, policy: DeviceSharePolicy): Promise<void>;
  revoke(shareId: string): Promise<void>;
  prepare(input: Omit<DeviceSharePrepare, 'op'>): Promise<DeviceSharePrepared>;
}
