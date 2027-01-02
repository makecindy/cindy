import path from 'node:path';
import { readCompanionCloudSync } from '../../../../desktop/src/shared/companionCloudSync.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { companionBotId, createCompanionCloudCommandCore } from '../../../../desktop/src/main/companion-cloud/commandCore.js';
import { isBotVisibleRemotely } from '../../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { listProjectAliases } from '../../../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import { listRecentWorkdirs } from '../../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { readBotLinkedProjects, setBotLinkedProject } from '../../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { listBotProjectOptions } from '../../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { loadSidebarSettingsSnapshot } from '../../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostCompanionAssembly } from '../companion-assembly.js';
import { createExecutionOwner, type ExecutionOwnerPorts } from './modelExecutionRuntime.js';

interface BotCommitPorts extends ExecutionOwnerPorts {
  companion(): ReturnType<typeof createHostCompanionAssembly> | null;
  publish(channel: typeof MAKER_PUSH.BOT_WORKBENCH_CHANGED, payload: { botId: string }): void;
  invalidateBot(botId: string): void;
}

export function createBotCommitRuntime(ports: BotCommitPorts) {
  const owner = createExecutionOwner(ports);
  const { client } = owner.snapshot;
  const root = ownerScopedUserDataPath();
  const account = activeOwnerScopeKey();
  const resource = captureBotResourceRoot(owner.lease.profile);
  resource(root);
  function syncState(botId: string) {
    return client.withMemberDatabase?.(db => {
      const row = db.prepare(`SELECT p.current_version AS version, v.capabilities_json AS config
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
        WHERE p.id = ?`).get(botId) as { version: number; config: string } | undefined;
      return row && { version: row.version, ...readCompanionCloudSync(JSON.parse(row.config)) };
    });
  }

  function forDocument(request: HostIpcHandlerContext) {
    const doc = owner.capture(request);
    const reply = () => {
      doc.reply();
      if (account !== activeOwnerScopeKey() || root !== ownerScopedUserDataPath())
        throwIpcError('OWNER_CHANGED', 'Companion account changed');
    };
    const track = (check: () => void) => request.registerReplyCheck!(() => {
      try { check(); return true; } catch { return false; }
    });
    track(reply);
    async function projectAccess(raw: string) {
      const botId = companionBotId(raw);
      if (botId.length > 128) throwIpcError('INVALID_PARAMS', 'Invalid companion');
      const file = path.join(botProfileDir(root, botId), 'workbench.json');
      const deliver = () => { reply(); resource(file, true); };
      const admit = () => { deliver(); doc.admit(); };
      admit();
      track(deliver);
      const hidden = () => loadSidebarSettingsSnapshot().hiddenProjectKeys;
      async function read(check: () => void) {
        check();
        const [linked, registered, aliases] = await Promise.all([
          readBotLinkedProjects(root, botId), listRecentWorkdirs(client, hidden()), listProjectAliases(client),
        ]);
        return listBotProjectOptions(linked, registered, aliases, hidden, check);
      }
      return {
        set(id: string, linked: boolean, actionGuard: () => void) {
          if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || typeof linked !== 'boolean')
            throwIpcError('INVALID_PARAMS', 'Invalid project link');
          const write = () => { actionGuard(); admit(); };
          return withBotProfileLocks([botId], async () => {
            write();
            const profile = await client.queryOne<{ status: string; hiddenAt: number | null }>(
              'SELECT status, hidden_at AS hiddenAt FROM bot_profiles WHERE id = ?', [botId]);
            write();
            if (!profile || !isBotVisibleRemotely(profile)) throwIpcError('NOT_FOUND', 'Companion unavailable');
            if (profile.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Companion inactive');
            const project = (await read(write)).find(item => item.id === id);
            write();
            if (!project || (linked && !project.linked && !project.available)) throwIpcError('NOT_FOUND', 'Project unavailable');
            await setBotLinkedProject(root, botId, {
              path: project.path, ...(project.deviceId ? { deviceId: project.deviceId } : {}),
            }, linked, write, deliver);
            deliver();
            ports.publish(MAKER_PUSH.BOT_WORKBENCH_CHANGED, { botId });
            deliver();
            ports.invalidateBot(botId);
            const result = await read(deliver);
            deliver();
            return result;
          });
        },
      };
    }
    async function setSync(raw: unknown, enabled: unknown, options?: unknown) {
      const botId = companionBotId(raw);
      doc.admit();
      const assembly = ports.companion();
      const binding = assembly?.captureSyncBinding();
      if (!binding || binding.snapshot !== owner.snapshot || binding.owner !== account || binding.realm !== owner.realm)
        throwIpcError('PRECONDITION_FAILED', 'Companion owner unavailable');
      const checks = new Set<() => void>();
      const deliver = () => {
        reply();
        if (ports.companion() !== assembly) throwIpcError('PRECONDITION_FAILED', 'Companion replaced');
        binding.assertDeliveryCurrent();
        for (const check of checks) check();
      };
      const write = () => { doc.admit(); binding.assertCurrent(); deliver(); };
      track(deliver);
      write();
      const hold = ports.authority.profileHoldGeneration();
      let committed = false;
      const result = await binding.observeWrite(commit => async (id, next, at, assertCurrent) => {
        if (id !== botId || (next !== enabled && !(enabled === false && next === true))) throwIpcError('PRECONDITION_FAILED', 'Unexpected sync target');
        write();
        const before = syncState(id);
        let committedVersion: number | undefined;
        try {
          await commit(id, next, at, () => { assertCurrent(); write(); }, version => { committedVersion = version; });
          committed = true;
        } catch (error) {
          deliver();
          if (before && before.off === next && committedVersion !== undefined && committedVersion > before.version
            && hold !== ports.authority.profileHoldGeneration()) {
            const after = syncState(id);
            committed = after?.version === committedVersion && after.off !== next &&
              (next ? after.since === at : after.since === before.since);
          }
          throw error;
        }
      }, () => binding.runtime.runCloudAction(write, doc.caller.signal, check => checks.add(check),
        active => createCompanionCloudCommandCore(write, () => active).setSync(botId, enabled, options)));
      deliver();
      if (!result.ok && result.code !== 'REMOTE_RESULT_UNKNOWN') {
        const clear = options && typeof options === 'object' && (options as { clearCloud?: unknown }).clearCloud === true;
        if (result.code === 'FAILED' && committed && !clear && hold !== ports.authority.profileHoldGeneration()) return { ok: true as const };
        write();
      }
      return result;
    }
    return { projectAccess, setSync };
  }
  return { forDocument, dispose: owner.dispose };
}
