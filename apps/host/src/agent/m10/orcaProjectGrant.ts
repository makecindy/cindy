import path from 'node:path';
import { assertProjectRootSync, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { createOverrideSettingsFile } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { normalizedProjectPath } from '../../../../desktop/src/main/maker-ipc/orcaWorkerProjectContextCore.js';
import { probeWorkerProject, resolveWorkerWorktreeSourceSelection } from '../../../../desktop/src/main/maker-ipc/orcaWorkerWorktreeCore.js';
import { createOrcaMemberCommands, type OrcaMemberCommandPorts } from '../../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureLocalSession, captureWindow, type OperationAuthority } from './deviceOperationOrigin.js';

type CreationPorts = Omit<OrcaMemberCommandPorts, 'projectOptions'>;
type Channel = 'maker:session:enable-orca' | 'maker:worker:create';

function denied(): never {
  throw new Error('[PERMISSION_DENIED] Original Orca project selection required');
}

function projectHistory(profile: string) {
  return createOverrideSettingsFile<{ byOwner: Record<string, string[]> }>({
    filePath: () => path.join(profile, 'orca-worker-projects.json'), defaults: { byOwner: {} },
    label: 'worker project history', logLoadedValue: false, logReadErrorDetails: false,
    log: createLogger('host-orca-projects'), preserveUnreadableFile: true,
    normalize(raw) {
      const values = (raw as { byOwner?: Record<string, unknown> } | null)?.byOwner ?? {};
      return { byOwner: Object.fromEntries(Object.entries(values).map(([key, paths]) => [
        key, Array.isArray(paths) ? paths.filter(item => typeof item === 'string' && path.isAbsolute(item)).slice(0, 10) : [],
      ])) };
    },
  });
}

export function createOrcaProjectGrant(ports: OperationAuthority) {
  const history = projectHistory(ports.profileDir);

  async function authorize(request: HostIpcHandlerContext, channel: Channel, lead: string, raw: Record<string, unknown>) {
    const scope = captureWindow(ports, request);
    const owner = scope.owner.dataOwnerId;
    const picked = request.pickedProject;
    if (!owner || !picked || !lead || raw.executionDeviceId !== undefined || raw.workerDialogue !== undefined ||
        (channel === 'maker:worker:create' && raw.leadSessionId !== lead)) denied();
    const body = structuredClone(raw);
    const selected: ProjectRootIdentity = { ...picked, ancestors: [...picked.ancestors] };
    const session = captureLocalSession(lead, owner);
    const project = body.projectPath === undefined ? selected.path : body.projectPath;
    const directory = body.workingDir === undefined ? project : body.workingDir;
    if (typeof project !== 'string' || typeof directory !== 'string' || !path.isAbsolute(directory) ||
        !path.isAbsolute(project) || project.length > 32768 || directory.length > 32768 || directory !== selected.path) denied();
    const guard = () => {
      scope.check();
      session.assertCurrent();
      assertProjectRootSync(selected);
    };
    guard();
    const root = await captureProjectRoot(directory);
    const base = await captureProjectRoot(project);
    const check = () => {
      guard();
      assertProjectRootSync(root);
      assertProjectRootSync(base);
    };
    check();
    const probe = () => probeWorkerProject(root.canonical, false, check, true);
    const info = await probe();
    check();
    if (!info.exists || root.canonical !== selected.canonical ||
        (root.canonical !== base.canonical && info.baseRepo !== base.canonical)) denied();
    let worktree: { sourceBranch: string } | undefined;
    if (body.worktree !== undefined) {
      const branch = (body.worktree as { sourceBranch?: unknown } | null)?.sourceBranch;
      if (typeof branch !== 'string' || !branch || branch.length > 1024) denied();
      const selection = await resolveWorkerWorktreeSourceSelection(root.canonical, branch, probe);
      check();
      if (!selection.sourceBranch) denied();
      worktree = { sourceBranch: selection.sourceBranch };
    }
    let used = false;
    return async (dependencies: CreationPorts) => {
      if (used) denied();
      used = true;
      check();
      const commands = createOrcaMemberCommands({
        ...dependencies,
        async projectOptions(event, id) {
          if (event !== request || id !== lead) denied();
          check();
          return {
            fields: { workingDir: directory, ...(worktree ? { worktree } : {}) },
            async remember() {
              check();
              await history.updateAtomic(({ value }) => {
                const previous = Object.hasOwn(value.byOwner, owner) ? value.byOwner[owner]! : [];
                const seen = new Set<string>();
                const next = [project, ...previous].filter(item => {
                  const key = normalizedProjectPath(item);
                  if (seen.has(key)) return false;
                  seen.add(key);
                  return true;
                }).slice(0, 10);
                return { byOwner: { ...value.byOwner, [owner]: next } };
              }, { assertWritable: check });
            },
          };
        },
      }, check);
      const result = channel === 'maker:session:enable-orca'
        ? await commands.enable(request, lead, body)
        : await commands.create(request, body);
      scope.deliver();
      session.assertCurrent();
      return result;
    };
  }
  return { authorize };
}
