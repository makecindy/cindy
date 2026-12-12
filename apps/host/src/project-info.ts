import { holdError, type ProfileHold } from './agent/profile-hold.js';
import { updateProjectInfo } from '../../desktop/src/main/projectInfoCore.js';
import {
  abortAllProjectImports,
  cancelProjectImport,
  dismissProjectImport,
  listProjectImports,
  subscribeProjectImportRegistered,
  subscribeProjectImportsChanged,
} from '../../desktop/src/main/projectImportCore.js';
import type { ProjectInfoAuthorization } from '../../desktop/src/main/projectInfoAuthorization.js';
import type { createPlatformClientBridge } from './platform/client-bridge.js';
import { PROJECT_IMPORTS_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';

export function createHostProjectInfoUpdate(deps: {
  platform(): ReturnType<typeof createPlatformClientBridge> | null;
  profileHold(): ProfileHold | null;
  changed(catalogChanged: boolean): void;
}) {
  const assertCurrent = () => {
    const held = deps.profileHold();
    if (held) throw holdError(held);
  };
  return async (input: unknown, source: { desktopRequest?: string; legacyDesktop?: boolean } = {}) => {
    const platform = deps.platform();
    let authorization: ProjectInfoAuthorization | undefined = { kind: 'host', assertCurrent };
    if (source.desktopRequest) {
      const requestId = source.desktopRequest;
      authorization = { kind: 'renderer', assertCurrent, assertBackgroundCurrent: assertCurrent, async check(check) {
        if (!platform || !platform.status().attached) throw Error('Desktop project window unavailable');
        try {
          const answer = await platform.call({ method: 'project.check', requestId, check });
          if (answer !== true) throw Error('Project authorization unavailable');
        } catch (error) {
          if ((error as { code?: string }).code === 'MUTATION_CANCELLED') throw Error('[MUTATION_CANCELLED] Project action cancelled');
          throw error;
        }
      } };
    } else if (source.legacyDesktop) {
      authorization = undefined;
    }
    const result = await updateProjectInfo(input, authorization);
    if (!result.importJob) {
      deps.changed(!!result.createdProjectKey);
    }
    return result;
  };
}

export function createHostProjectImports(deps: {
  publish: (event: Record<string, unknown>) => void;
}) {
  const unsubscribeChanged = subscribeProjectImportsChanged(({ ownerStamp, jobs }) => {
    deps.publish({
      type: 'plugin_push',
      channel: PROJECT_IMPORTS_CHANGED_CHANNEL,
      payload: { jobs },
      ownerStamp,
    });
  });
  const unsubscribeRegistered = subscribeProjectImportRegistered(() => {
    deps.publish({ type: 'project_aliases_changed', catalogChanged: true });
  });
  return {
    listProjectImports: async () => listProjectImports(),
    cancelProjectImport: async (input: unknown) => cancelProjectImport(input),
    dismissProjectImport: async (input: unknown) => dismissProjectImport(input),
    close: async () => {
      unsubscribeChanged();
      unsubscribeRegistered();
      await abortAllProjectImports();
    },
  };
}
