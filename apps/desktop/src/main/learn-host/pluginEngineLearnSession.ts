import type { Effort, Maker, PermissionMode } from '@cindy/maker-core';

import { PluginEngineUnsupportedError } from '../maker-host/engineKind.js';

export type LearnPluginEngineAdmission = (target: {
  providerId: string | null;
  model: string;
  effort: string | null;
  permissionMode: string;
}) => Promise<{ model: string; effort: string; permissionMode: string }>;

export async function createPluginEngineLearnSession(
  deps: {
    maker: Pick<Maker, 'createSession'>;
    admitPluginEngine: LearnPluginEngineAdmission;
    assertCurrent(): void;
    setSessionProvider: (sessionId: string, providerId: string) => void;
  },
  opts: { id: string; workingDir: string; title: string },
  origin: { model?: string; effort?: string; agentDeviceId?: string },
  providerId: string,
): ReturnType<Maker['createSession']> {
  const engineDeviceId = origin.agentDeviceId?.trim() || undefined;
  const admitted = engineDeviceId
    ? { model: origin.model || 'default', effort: origin.effort ?? '', permissionMode: 'default' }
    : await deps.admitPluginEngine({
        providerId,
        model: origin.model || 'default',
        effort: origin.effort ?? null,
        permissionMode: 'default',
      });
  deps.assertCurrent();
  if (admitted.permissionMode === 'bypassPermissions') throw new PluginEngineUnsupportedError('Learn');
  deps.setSessionProvider(opts.id, providerId);
  return deps.maker.createSession({
    id: opts.id,
    agentKind: 'acp',
    providerId,
    ...(engineDeviceId ? { agentDeviceId: engineDeviceId } : {}),
    workingDir: opts.workingDir,
    model: admitted.model,
    ...(admitted.effort ? { effort: admitted.effort as Effort } : {}),
    fastMode: false,
    permissionMode: admitted.permissionMode as PermissionMode,
    title: opts.title,
  });
}
