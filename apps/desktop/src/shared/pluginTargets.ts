import type { PluginTaskPermissionMode, PluginTaskRoute } from './pluginTasks.js';
import type { PluginMessageAttachment } from './pluginAttachments.js';

export type PluginTargetKind = 'project' | 'task' | 'bot';
export type PluginTargetDelivery = 'queue' | 'steer';
export interface PluginTargetWorktreeStatus {
  worktreeBaseStaleReason?: 'not-on-remote' | 'fetch-failed';
}
export function pluginTargetWorktreeStatus(reason: unknown): PluginTargetWorktreeStatus {
  return reason === 'not-on-remote' || reason === 'fetch-failed' ? { worktreeBaseStaleReason: reason } : {};
}
export interface PluginTargetRef {
  kind: PluginTargetKind;
  id: string;
}
export interface PluginTargetView extends PluginTargetRef {
  label: string;
  detail: string;
}
export interface PluginTargetCandidate {
  id: string;
  label: string;
  detail: string;
  alias?: string;
}
export type PluginTargetRequest =
  | { kind: 'capabilities' }
  | { kind: 'list'; targetKind: PluginTargetKind }
  | { kind: 'resolve'; target: PluginTargetRef; session?: never }
  | { kind: 'resolve'; session: string; target?: never }
  | {
      kind: 'send';
      requestKey: string;
      target: PluginTargetRef;
      text: string;
      context?: string;
      attachments?: PluginMessageAttachment[];
      title?: string;
      autoTitle?: boolean;
      route?: PluginTaskRoute;
      permissionMode?: PluginTaskPermissionMode;
      delivery?: PluginTargetDelivery;
      delegation?: { task: string };
      invocationId?: string;
      useWorktree?: boolean;
      baseRef?: string;
    }
  | { kind: 'get'; requestKey: string }
  | { kind: 'cancel'; requestKey: string };
