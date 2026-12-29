import { inheritedSessionSpeed } from '../../../shared/pluginEngines';
import { imText } from './imText';
import type { Effort, EngineKind, PermissionMode } from '@cindy/maker-core';

import { makerToDbEngineKind } from '../../../shared/agentKindConversion';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current';
import { openSession, type SessionOpenBody } from '../../localDb/sessionOpening';

export interface ChannelSessionRoute {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort?: Effort | '';
  fastMode?: boolean | 'ultrafast';
  permissionMode: PermissionMode;
  workingDir: string;
  workspaceKind?: 'project' | 'dialogue';
  title?: string;
}

export interface AdmittedChannelRoute {
  model: string;
  providerId: string | null;
  effort?: Effort | '';
  fastMode?: boolean | 'ultrafast';
}

export function captureChannelAccount(): () => void {
  const owner = getCurrentDbClientSnapshot();
  return () => {
    if (!owner || getCurrentDbClientSnapshot() !== owner) {
      throw new Error(imText('imBot.text.shared.session.accountChanged'));
    }
  };
}

export async function openChannelSession<T>(
  id: string,
  route: ChannelSessionRoute,
  commit: (admitted: AdmittedChannelRoute, assertCurrent: () => void) => Promise<T>,
  assertAccount?: () => void,
): Promise<T> {
  const body: SessionOpenBody = {
    ...(route.title ? { title: route.title } : {}),
    agentKind: makerToDbEngineKind(route.agentKind) as SessionOpenBody['agentKind'],
    model: route.model,
    providerId: route.providerId,
    ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
    ...(route.effort !== undefined ? { effort: route.effort } : {}),
    ...(route.fastMode !== undefined ? inheritedSessionSpeed(route.agentKind, route.fastMode) : {}),
    permissionMode: route.permissionMode,
    ...(route.workspaceKind ? { workspaceKind: route.workspaceKind } : {}),
    workingDir: route.workingDir,
  };
  const { value } = await openSession(
    { id, body, ...(assertAccount ? { assertCurrent: assertAccount } : {}) },
    async (row, assertCurrent) =>
      commit(
        {
          model: row.model,
          providerId: row.providerId ?? null,
          ...(route.effort !== undefined ? { effort: row.effort as Effort | '' } : {}),
          ...(route.fastMode !== undefined ? { fastMode: row.fastMode } : {}),
        },
        assertCurrent,
      ),
  );
  return value;
}
