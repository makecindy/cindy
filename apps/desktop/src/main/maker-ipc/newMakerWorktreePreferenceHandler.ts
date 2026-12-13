import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface NewMakerWorktreePreferenceHandlerDeps {
  isDeviceLinkInvoke(): boolean;
  assertTrustedCaller(event: unknown): void;
  broadcast(
    channel: typeof MAKER_PUSH.WORKTREE_PREF_APPLY,
    payload: { worktreeEnabled: boolean; worktreeMode?: 'on-demand' },
  ): void;
}

export function registerNewMakerWorktreePreferenceHandler(
  registry: IpcHandlerRegistry,
  deps: NewMakerWorktreePreferenceHandlerDeps,
): void {
  registry.handle(MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_PREF, (event, pref: unknown) => {
    if (!deps.isDeviceLinkInvoke()) {
      deps.assertTrustedCaller(event);
    }
    if (!pref || typeof pref !== 'object') {
      throwIpcError('INVALID_PARAMS', 'pref required');
    }
    const p = pref as { worktreeEnabled?: unknown; worktreeMode?: unknown };
    if (typeof p.worktreeEnabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'worktreeEnabled must be boolean');
    }
    deps.broadcast(MAKER_PUSH.WORKTREE_PREF_APPLY, {
      worktreeEnabled: p.worktreeEnabled,
      ...(p.worktreeEnabled && p.worktreeMode === 'on-demand' ? { worktreeMode: 'on-demand' as const } : {}),
    });
  });
}
