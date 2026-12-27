import type { ProjectCatalogEntry, ProjectRemovalChange } from './projectWorkspaces.js';
import { isPathWithin } from './paths.js';
import { planProjectWorkspaces, releasedProjectNames } from './projectWorkspaces.js';
import type { SlackHookStore } from './store.js';

export interface ProjectCatalogSnapshot {
  projects: ProjectCatalogEntry[];
  isCurrent(): boolean;
  isRemoved(directory: string): boolean;
  isRegistered(directory: string): boolean;
}

export interface ProjectWorkspaceSyncDeps {
  getStore(): SlackHookStore | null;
  loadCatalog(): Promise<ProjectCatalogSnapshot | null>;
  registerDirectory(directory: string): Promise<void>;
  onSynced(result: {
    changed: boolean;
    mappingChanged: boolean;
    releasedNames: string[];
  }): void;
  debounceMs?: number;
  log: { warn(msg: string): void };
}

export interface ProjectWorkspaceSync {
  run(assertCurrent?: () => void): Promise<void>;
  setProjectRemoved(directory: string, removed: boolean, assertCurrent?: () => void): Promise<void>;
  schedule(): void;
  dispose(): void;
}

export function createProjectWorkspaceSync(deps: ProjectWorkspaceSyncDeps): ProjectWorkspaceSync {
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  async function syncOnce(assertCurrent?: () => void, change?: ProjectRemovalChange): Promise<boolean> {
    assertCurrent?.();
    const store = deps.getStore();
    if (!store) return false;
    if (store.get().projectCatalogMigrated !== true) {
      const ready = await deps.loadCatalog();
      assertCurrent?.();
      if (!ready || !ready.isCurrent() || deps.getStore() !== store) return false;
      let failed = false;
      for (const directory of Object.values(store.get().workspaces)) {
        if (!ready.isCurrent() || deps.getStore() !== store) return false;
        assertCurrent?.();
        try {
          await deps.registerDirectory(directory);
        } catch (err) {
          failed = true;
          deps.log.warn(
            `project registration for a configured IM directory failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        assertCurrent?.();
      }
      if (failed) return false;
      if (!ready.isCurrent() || deps.getStore() !== store) return false;
      assertCurrent?.();
      store.markProjectCatalogMigrated();
    }
    const catalog = await deps.loadCatalog();
    assertCurrent?.();
    if (!catalog || !catalog.isCurrent() || deps.getStore() !== store) return false;
    const state = store.get();
    const plan = planProjectWorkspaces({
      current: state.workspaces,
      retired: state.retiredWorkspaces ?? {},
      removed: state.removedProjects ?? {},
      projects: catalog.projects,
      isRegistered: catalog.isRegistered,
      ...(change ? { change } : {}),
    });
    if (change?.removed && !Object.values(plan.removed).some((root) =>
      isPathWithin(root, change.directory) && isPathWithin(change.directory, root))) {
      throw new Error('IM project is no longer available');
    }
    const releasedNames = plan.changed
      ? releasedProjectNames(
          { workspaces: state.workspaces, retired: state.retiredWorkspaces ?? {}, removed: state.removedProjects ?? {} },
          plan,
        )
      : [];
    assertCurrent?.();
    if (plan.changed) store.applyProjectWorkspaces(plan);
    deps.onSynced({ changed: plan.changed, mappingChanged: plan.mappingChanged, releasedNames });
    return true;
  }

  function enqueue(work: () => Promise<void>): Promise<void> {
    const next = chain.then(work);
    chain = next.catch(() => {});
    return next;
  }

  function run(assertCurrent?: () => void): Promise<void> {
    return enqueue(async () => {
      if (disposed) return;
      try {
        await syncOnce(assertCurrent);
      } catch (err) {
        if (assertCurrent) throw err;
        deps.log.warn(
          `project list sync for IM bots failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  return {
    run,
    setProjectRemoved(directory, removed, assertCurrent) {
      return enqueue(async () => {
        const ready = !disposed && (!removed || await syncOnce(assertCurrent));
        if (!ready || !(await syncOnce(assertCurrent, { directory, removed }))) {
          throw new Error('IM project list is not ready');
        }
      });
    },
    schedule() {
      if (disposed || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void run();
      }, deps.debounceMs ?? 400);
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
