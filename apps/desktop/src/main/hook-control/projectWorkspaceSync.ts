import type { ProjectCatalogEntry } from './projectWorkspaces.js';
import { planProjectWorkspaces, releasedProjectNames } from './projectWorkspaces.js';
import type { SlackHookStore } from './store.js';

export interface ProjectCatalogSnapshot {
  projects: ProjectCatalogEntry[];
  isCurrent(): boolean;
  isRemoved(directory: string): boolean;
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
  schedule(): void;
  dispose(): void;
}

export function createProjectWorkspaceSync(deps: ProjectWorkspaceSyncDeps): ProjectWorkspaceSync {
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const readStoreStrict = (store: SlackHookStore) =>
    store.getStrict ? store.getStrict() : store.get();

  async function syncOnce(assertCurrent?: () => void): Promise<void> {
    assertCurrent?.();
    const store = deps.getStore();
    if (!store) return;
    if (readStoreStrict(store).projectCatalogMigrated !== true) {
      const ready = await deps.loadCatalog();
      assertCurrent?.();
      if (!ready || !ready.isCurrent() || deps.getStore() !== store) return;
      let failed = false;
      for (const directory of Object.values(readStoreStrict(store).workspaces)) {
        if (!ready.isCurrent() || deps.getStore() !== store) return;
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
      if (failed) return;
      if (!ready.isCurrent() || deps.getStore() !== store) return;
      assertCurrent?.();
      store.markProjectCatalogMigrated();
    }
    const catalog = await deps.loadCatalog();
    assertCurrent?.();
    if (!catalog || !catalog.isCurrent() || deps.getStore() !== store) return;
    const state = readStoreStrict(store);
    const plan = planProjectWorkspaces({
      current: state.workspaces,
      retired: state.retiredWorkspaces ?? {},
      projects: catalog.projects,
    });
    const releasedNames = plan.changed
      ? releasedProjectNames(
          { workspaces: state.workspaces, retired: state.retiredWorkspaces ?? {} },
          { workspaces: plan.workspaces, retired: plan.retired },
        )
      : [];
    assertCurrent?.();
    if (plan.changed) store.applyProjectWorkspaces(plan);
    deps.onSynced({ changed: plan.changed, mappingChanged: plan.mappingChanged, releasedNames });
  }

  function run(assertCurrent?: () => void): Promise<void> {
    const next = chain.then(async () => {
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
    chain = next.catch(() => {});
    return next;
  }

  return {
    run,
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
