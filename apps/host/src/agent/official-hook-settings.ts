import { eq } from 'drizzle-orm';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { HOOK_CONTROL_INVOKE as channel, type SlackHookView } from '../../../desktop/src/shared/hookControlIpc.js';
import { normalizeProjectKey } from '../../../desktop/src/shared/projectKeys.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { validateExistingLocalProjectDirectory, validateLocalProjectDirectory } from '../../../desktop/src/main/projectDirectoryRoot.js';
import { loadSidebarSettingsSnapshot, setProjectHidden } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { captureOfficialManager } from '../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { readImProjectCatalog, readImProjectCatalogInTransaction } from '../../../desktop/src/main/hook-control/projectCatalogCore.js';
import { planProjectWorkspaces, releasedProjectNames } from '../../../desktop/src/main/hook-control/projectWorkspaces.js';
import type { createHostOfficialTelegramConnection } from '../official-telegram-connection.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { createImOfficialBindings, IM_OFFICIAL_CHANNELS } from '../assembly/im-official.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../assembly/domain-admission.js';

type Connection = Pick<ReturnType<typeof createHostOfficialTelegramConnection>, 'officialSettings' | 'projectsChanged'>;
interface OfficialHookSettingsPorts {
  profileDir: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  profileHoldGeneration(): number;
  connection(): Connection | null;
  isCompanionShadowed(id: string): boolean;
  publish(view: SlackHookView): void;
}

const queues = new WeakMap<Connection, Promise<void>>();
const unavailable = () => createIpcError('PRECONDITION_FAILED', 'Official Hook settings changed');

export function createOfficialHookSettingsAdapter(ports: OfficialHookSettingsPorts) {
  const bind = (name: (typeof IM_OFFICIAL_CHANNELS)[number]): HostIpcBinding => async (args, ctx) => {
    const connection = ports.connection();
    if (!connection || !ctx.assertCallerAuthorized || ctx.caller !== 'local') throw unavailable();
    const authorized = ctx.assertCallerAuthorized;
    authorized();
    const owner = { ...ctx.owner };
    const lease = ports.admission();
    const write = captureDomainAdmission(ports.profileDir, lease);
    const generation = ports.profileHoldGeneration();
    const db = getCurrentDbClientSnapshot();
    const original = connection.officialSettings();
    const { store, manager } = original;
    const deliver = () => {
      ctx.signal.throwIfAborted();
      authorized();
      if (ports.admission() !== lease) throw unavailable();
      if (lease?.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else write();
      const active = getActiveDataOwnerPushStamp();
      if (!owner.dataOwnerId || active.dataOwnerId !== owner.dataOwnerId || active.ownerGeneration !== owner.ownerGeneration ||
          isAppSessionBoundaryPending() || !db || db.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== db ||
          ports.connection() !== connection) throw unavailable();
    };
    const admit = captureOfficialManager(manager, () => connection.officialSettings().manager, () => {
      write();
      deliver();
      if (ports.profileHoldGeneration() !== generation) throw unavailable();
      original.assertCurrent();
      const current = connection.officialSettings();
      if (current.store !== store) throw unavailable();
    });
    let committed = false;
    const check = () => committed ? deliver() : admit();
    check();
    ctx.registerReplyCheck?.(() => { try { deliver(); return true; } catch { return false; } });
    const withWriter = <T>(action: () => T, onProjectPublication?: (settle: (committed: boolean) => void) => void) => {
      check();
      if (!store.withWriteAdmission) throw unavailable();
      return store.withWriteAdmission(name === channel.GET || committed ? () => { throw unavailable(); } : admit, action, onProjectPublication);
    };
    let projectDirectory: string | undefined;
    const register = async (directory: string) => {
      check();
      const lexical = validateLocalProjectDirectory(directory);
      if (!lexical.ok) return lexical;
      const physical = await validateExistingLocalProjectDirectory(lexical.workingDir);
      check();
      if (!physical.ok) return physical;
      projectDirectory = lexical.workingDir;
      return { ok: true as const };
    };
    const syncRegisteredProject = async () => {
      const directory = projectDirectory;
      if (!directory) throw unavailable();
      const initial = withWriter(() => store.get());
      const directories: string[] = [];
      for (const dir of initial.projectCatalogMigrated ? [] : Object.values(initial.workspaces)) {
        const lexical = validateLocalProjectDirectory(dir);
        if (!lexical.ok) throw createIpcError('INVALID_PARAMS', lexical.message);
        const prior = await validateExistingLocalProjectDirectory(lexical.workingDir);
        check();
        if (!prior.ok) throw createIpcError('INVALID_PARAMS', prior.message);
        directories.push(lexical.workingDir);
      }
      let change: Parameters<Connection['projectsChanged']>[0] | undefined;
      const registered = await upsertRecentWorkdir(directory, Date.now(), process.platform, db!.client, check, undefined, {
        directories,
        async publish(commit) {
          await setProjectHidden({ ...owner, projectKey: normalizeProjectKey(directory), hidden: false }, { assertWritable: check }, {
            show: directories.map(dir => normalizeProjectKey(dir)!),
            publish(hiddenKeys) {
              let settle: ((committed: boolean) => void) | undefined;
              try {
                commit(member => {
                  const catalog = readImProjectCatalogInTransaction(member, hiddenKeys);
                  const state = withWriter(() => store.get());
                  if (JSON.stringify(state.workspaces) !== JSON.stringify(initial.workspaces)) throw unavailable();
                  const current = { workspaces: state.workspaces, retired: state.retiredWorkspaces ?? {}, removed: state.removedProjects ?? {} };
                  const plan = planProjectWorkspaces({ current: current.workspaces, retired: current.retired, removed: current.removed,
                    projects: catalog.projects, isHidden: catalog.isRemoved, change: { directory, removed: false } });
                  const releasedNames = plan.changed ? releasedProjectNames(current, plan) : [];
                  if (plan.changed || !state.projectCatalogMigrated) withWriter(() => store.applyProjectWorkspaces(plan), receipt => { settle = receipt; });
                  change = { mappingChanged: plan.mappingChanged, releasedNames };
                });
              } catch (error) {
                settle?.(false);
                throw error;
              }
              committed = true;
              settle?.(true);
            },
          });
        },
      });
      if (!registered || !change) {
        check();
        throw createIpcError('INTERNAL', 'Could not register the official Hook project');
      }
      check();
      try {
        connection.projectsChanged(change);
      } catch (error) {
        if (!committed || (error as { code?: string })?.code !== 'WRITER_STILL_RUNNING') throw error;
        deliver();
      }
      return;
    };
    const removeProjectFromIm = async (directory: string) => {
      const catalog = await readImProjectCatalog(() => loadSidebarSettingsSnapshot().hiddenProjectKeys);
      check();
      if (!catalog?.isCurrent()) throw unavailable();
      const state = withWriter(() => store.get());
      const current = { workspaces: state.workspaces, retired: state.retiredWorkspaces ?? {}, removed: state.removedProjects ?? {} };
      const plan = planProjectWorkspaces({ current: current.workspaces, retired: current.retired, removed: current.removed,
        projects: catalog.projects, isHidden: catalog.isRemoved, change: { directory, removed: true } });
      if (!plan.changed) return;
      withWriter(() => store.applyProjectWorkspaces(plan));
      connection.projectsChanged({ mappingChanged: plan.mappingChanged, releasedNames: releasedProjectNames(current, plan) });
    };
    const run = async () => {
      check();
      const scopedStore = {
        get: () => withWriter(() => store.get()),
        setProviderDefaultWorkspace: store.setProviderDefaultWorkspace.bind(store),
        setCompanionBotId: (...a: Parameters<typeof store.setCompanionBotId>) => withWriter(() => store.setCompanionBotId(...a)),
        setXCompanionBotId: (id: string | null) => withWriter(() => store.setXCompanionBotId(id)),
      };
      const scopedManager = Object.create(manager) as typeof manager;
      scopedManager.snapshot = () => withWriter(() => manager.snapshot());
      scopedManager.revokeTeam = id => manager.revokeTeam(id, check, () => { committed = true; });
      const settings = { store: scopedStore, manager: scopedManager, assertCurrent: check };
      const bindings = createImOfficialBindings({
        settings: () => settings, admission: () => ({ assertCurrent: check }), captureOwner: () => check,
        async requireCompanion(id) {
          const [row] = await db!.client.drizzle.select({ status: botProfiles.status }).from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
          check();
          if (row?.status !== 'active' || ports.isCompanionShadowed(id)) throw createIpcError('INVALID_PARAMS', 'Companion is unavailable');
        },
        registerProject: register,
        syncProjectWorkspaces: syncRegisteredProject,
        removeProjectFromIm,
        broadcast(view) { check(); ports.publish(view); },
      });
      const result = await withWriter(() => bindings[name](args, ctx));
      deliver();
      return result;
    };
    const previous = queues.get(connection) ?? Promise.resolve();
    const pending = previous.then(run);
    const drained = pending.then(() => {}, () => {});
    queues.set(connection, drained);
    try { return await pending; } finally { if (queues.get(connection) === drained) queues.delete(connection); }
  };
  return Object.fromEntries(IM_OFFICIAL_CHANNELS.map(name => [name, bind(name)])) as Record<(typeof IM_OFFICIAL_CHANNELS)[number], HostIpcBinding>;
}
