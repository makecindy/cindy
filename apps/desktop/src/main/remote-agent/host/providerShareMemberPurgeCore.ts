import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseProviderSharePeer, providerShareGuestPeer } from '@cindy/device-link';
import type { ProviderShareUsageStore } from '../../device-link/providerShareUsageStore.js';

export function createProviderShareMemberPurger(options: {
  userDataDir: string;
  usage: ProviderShareUsageStore;
  current: {
    purgeControllers(match: (peer: string) => boolean, requireComplete: boolean, guard?: () => void): Promise<void>;
    activeControllers(): readonly string[];
  };
  ownerScope: () => string;
  ownerDeviceId: () => string | null | undefined;
  isCurrent: () => boolean;
  hasAccess: (controller: string) => boolean;
}): (match: (controller: string) => boolean, requireComplete?: boolean) => Promise<void> {
  const { usage, current } = options;
  let memberPurgeWork: Promise<void> = Promise.resolve();
  const purgeMemberControllers = (match: (controller: string) => boolean, requireComplete = false): Promise<void> => {
    const work = memberPurgeWork.then(async () => {
      const ownerScope = options.ownerScope();
      const ownerDeviceId = options.ownerDeviceId();
      if (!ownerDeviceId) throw new Error('Provider share owner device is unavailable');
      const assertCurrent = () => {
        if (!options.isCurrent() || options.ownerScope() !== ownerScope || options.ownerDeviceId() !== ownerDeviceId) {
          throw new Error('Provider share cleanup owner changed');
        }
      };
      assertCurrent();
      const pending = usage.listPendingMemberCleanup(ownerScope, ownerDeviceId).filter((member) =>
        match(providerShareGuestPeer(member.shareId, member.memberId, 'membership-cleanup')));
      const belongs = (controller: string, member: typeof pending[number]) => {
        const peer = parseProviderSharePeer(controller);
        return peer?.role === 'guest' && peer.shareId === member.shareId && peer.memberId === member.memberId;
      };
      const guarded = (controller: string) => match(controller)
        && (pending.some((member) => belongs(controller, member)) || !options.hasAccess(controller));
      const indexFile = path.join(options.userDataDir, 'remote-agent', 'guest-sessions.json');
      const readIndex = async (): Promise<Array<Record<string, unknown>>> => {
        let raw: string;
        try { raw = await fsp.readFile(indexFile, 'utf8'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw error;
        }
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid guest cleanup index');
        const records = Object.values(parsed);
        if (records.some((record) => !record || typeof record !== 'object' || Array.isArray(record)
          || typeof (record as Record<string, unknown>).controller !== 'string')) {
          throw new Error('Invalid guest cleanup index record');
        }
        return records as Array<Record<string, unknown>>;
      };
      const before = pending.length ? await readIndex() : [];
      for (const member of pending) {
        const scopes = before.filter((record) => belongs(record.controller as string, member)).map((record) => ({
          controller: record.controller as string,
          ...(typeof record.relay === 'string' && record.relay ? { relay: record.relay } : {}),
        }));
        for (const controller of current.activeControllers()) {
          if (belongs(controller, member)) scopes.push({ controller });
        }
        assertCurrent();
        await usage.rememberMemberCleanupScopes(member, scopes);
      }
      assertCurrent();
      await current.purgeControllers(guarded, requireComplete, assertCurrent);
      assertCurrent();
      const directoryKey = (scope: string) => createHash('sha256').update(scope).digest('hex').slice(0, 16);
      const scopes = usage.listPendingMemberCleanup(ownerScope, ownerDeviceId)
        .filter((member) => pending.some((item) => item.shareId === member.shareId && item.memberId === member.memberId
          && item.joinedAt === member.joinedAt && item.present === member.present))
        .flatMap((member) => member.cleanupScopes ?? []);
      for (const scope of scopes) {
        assertCurrent();
        const controllerKey = directoryKey(scope.controller);
        const guestKey = directoryKey(scope.relay ? `${scope.controller}\0relay:${scope.relay}` : scope.controller);
        const cleanupRoot = path.resolve(options.userDataDir, 'remote-agent');
        for (const [directory, key] of [['workspaces', controllerKey], ['attachments', controllerKey],
          ['guest-homes', guestKey], ['workspace-layouts', guestKey]] as const) {
          const target = path.resolve(cleanupRoot, directory, key);
          const relative = path.relative(cleanupRoot, target);
          if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid guest cleanup directory');
          assertCurrent();
          await fsp.rm(target, { recursive: true, force: true });
        }
      }
      const after = pending.length ? await readIndex() : [];
      for (const member of pending) {
        const unfinished = after.some((record) => belongs(record.controller as string, member)
          && ['hostSessionIds', 'nativeIds', 'members', 'relayDevices', 'forgetPending', 'forkWorkspaces', 'attachmentRunIds']
            .some((field) => record[field] !== undefined && (record[field] === null
              || typeof record[field] !== 'object' || Object.keys(record[field] as object).length > 0)));
        if (unfinished) throw new Error('Provider share legacy history cleanup is still pending');
        assertCurrent();
        await usage.acknowledgeMemberCleanup(member);
      }
    });
    memberPurgeWork = work.catch(() => undefined);
    return work;
  };
  return purgeMemberControllers;
}
