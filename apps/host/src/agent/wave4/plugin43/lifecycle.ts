import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { PluginRosterMetadata } from '../../../../../desktop/src/main/plugin-usage/rosterBriefsCore.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { markGhostRecommendationInstalled, recordGhostAdded } from '../../../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Result = { ghost: InstalledGhost };
type Guard = { check(): void; deliver(): void };
type Caller = HostIpcHandlerContext;
interface Packages {
  inspect(ctx: Caller, reference: string, options?: unknown): Promise<{
    ticket: string; manifest: InstalledGhost['manifest']; packageSha256: string;
  }>;
  install(ctx: Caller, ticket: string, enable?: boolean): Promise<Result>;
  update(ctx: Caller, ticket: string): Promise<Result>;
}

export function createPluginCompletion(runtime: Runtime, log: { warn(message: string): void }) {
  const { manager } = runtime;
  let roster: PluginRosterMetadata | undefined;
  let pending = Promise.resolve();
  let admitting: (() => void) | undefined;
  function remember(id: string, verify: () => void) {
    const operation = pending.then(async () => {
      verify();
      admitting = verify;
      try {
        roster ??= new PluginRosterMetadata({
          filePath: runtime.root('plugin-usage', 'roster.json'), failed: new Set(),
          isCurrent() { admitting?.(); return !!admitting; },
          async summarize() { throw new Error('Roster summaries are unavailable during installation'); },
          warn() { log.warn('Plugin roster metadata unavailable'); },
        });
        await roster.noteInstallation(id, Date.now());
      } catch (error) {
        roster?.close();
        roster = undefined;
        throw error;
      } finally { admitting = undefined; }
    });
    pending = operation.catch(() => {});
    return operation;
  }
  async function finish(scope: Guard, ghost: InstalledGhost, fresh: boolean, notify = false, mark = fresh) {
    const id = installedGhostStoragePart(ghost);
    const { approval } = ghost;
    function verify() {
      scope.deliver();
      if (approval.state !== 'approved' || !manager.readApprovedInstallReceipt(id, approval.revision))
        throwIpcError('PRECONDITION_FAILED', 'Plugin receipt changed');
    }
    function effect(label: string, apply: () => void) {
      try {
        verify();
        scope.check();
        apply();
      } catch {
        scope.deliver();
        try { log.warn(label); } catch {}
      }
    }
    effect('Plugin roster refresh unavailable after commit', () => {
      if (notify) manager.notifyRosterChanged();
      else if (!manager.listReadOnly().some(item => item.dir === ghost.dir && item.approval.state === 'approved' &&
          approval.state === 'approved' && item.approval.revision === approval.revision))
        throw new Error('Plugin not visible in roster');
    });
    let recorded = false;
    effect('Plugin addition history unavailable after commit', () => { recordGhostAdded(id); recorded = fresh; });
    if (mark) effect('Plugin recommendation unavailable after commit', () => markGhostRecommendationInstalled(id));
    if (recorded) runtime.refreshRoster(() => { verify(); scope.check(); });
    if (fresh) {
      try { await remember(id, () => { verify(); scope.check(); }); }
      catch { try { log.warn('Plugin roster installation time unavailable'); } catch {} }
    }
    scope.deliver();
    return { ghost };
  }

  let packages: Packages | undefined;
  let factory: ((runtime: Runtime) => Packages) | undefined;
  function bindPackages(create: (runtime: Runtime) => Packages, capture: () => Guard) {
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== runtime.ownerId || (factory && factory !== create))
      throwIpcError('PRECONDITION_FAILED', 'Plugin package binding changed');
    const bound = packages ??= create(runtime);
    factory = create;
    async function apply(ctx: Caller, ticket: string, update: boolean, enable?: boolean) {
      const scope = capture();
      const result = update ? await bound.update(ctx, ticket) : await bound.install(ctx, ticket, enable);
      return finish(scope, result.ghost, !update);
    }
    return {
      inspect: (ctx: Caller, reference: string, options?: unknown) => bound.inspect(ctx, reference, options),
      install: (ctx: Caller, ticket: string, enable?: boolean) => apply(ctx, ticket, false, enable),
      update: (ctx: Caller, ticket: string) => apply(ctx, ticket, true),
    };
  }
  return { finish, bindPackages };
}
