import { createHostImportRuntime, type HostImportRuntimePorts } from './import-project-runtime.js';
import { resolveClaudeProjectsRoot } from '../../../desktop/src/main/session-import/sources/claude.js';
import { bindProjectDispatch } from './import-project-dispatch.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertProjectRootSync, captureProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readAtResourceRootGrants } from '../../../desktop/src/main/projectDirectoryStore.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import type { ProjectOperationResource } from '../../../desktop/src/main/utils/importProjectOperationLease.js';
import { createImportProjectOperations } from '../assembly/import-project-operations.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from './provisional-session-commit.js';

function refused(): never {
  throw Object.assign(new Error('Project resource unavailable'), { code: 'PRECONDITION_FAILED' });
}

export function pinImportProjectDirectory(root: ProjectRootIdentity, authorize: () => void): ProjectOperationResource {
  authorize();
  assertProjectRootSync(root);
  const pin = pinDirectory(root.canonical, root.canonical, { allowChildChanges: true });
  let closed = false;
  const assertCurrent = () => {
    if (closed) refused();
    authorize();
    assertProjectRootSync(root);
    const stat = fs.lstatSync(root.canonical, { bigint: true });
    if (!stat.isDirectory() || !stat.ino || stat.dev !== pin.stat.dev || stat.ino !== pin.stat.ino) refused();
  };
  try { assertCurrent(); } catch (error) { pin.close(); throw error; }
  return {
    identity: pin.stat.dev + ':' + pin.stat.ino,
    assertCurrent,
    pathFor(file) {
      assertCurrent();
      if (!path.isAbsolute(file) || file.split(path.sep).includes('..')) refused();
      const relative = path.relative(root.canonical, file);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) refused();
      let anchored = pin.path;
      for (const part of relative.split(path.sep).filter(Boolean)) {
        anchored = path.join(anchored, part);
        if (fs.lstatSync(anchored, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) refused();
      }
      return anchored;
    },
    close() {
      if (!closed) pin.close();
      closed = true;
    },
  };
}

export function createHostImportProjectSources(ports: {
  profileDir: string;
  admission(): (AdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  authority: HostTaskWriteAdmissionDeps;
}) {
  const owner = ports.authority.readOwnerStamp();
  const database = getCurrentDbClientSnapshot();
  const lease = ports.admission();
  if (!database || !owner.dataOwnerId || database.userId !== owner.dataOwnerId ||
      !lease || lease.profile !== fs.realpathSync.native(ports.profileDir)) refused();
  const assertBound = () => {
    assertHostTaskOwner(ports.authority, owner);
    if (getCurrentDbClientSnapshot() !== database || ports.admission() !== lease ||
        fs.realpathSync.native(getUserDataDir()) !== lease.profile) refused();
  };
  const assertReply = () => {
    assertBound();
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  };
  assertBound();
  lease.assertCurrent();
  const capture = () => {
    assertReply();
    const write = captureHostTaskWriteAdmission(ports.authority, { owner });
    return { client: database.client, lease: { profile: lease.profile, assertReply, assertCurrent() { assertBound(); lease.assertCurrent(); write(); } } };
  };
  const registeredRoot = (dir: string) => {
    assertReply();
    const grant = readAtResourceRootGrants([dir]).find(grant => !grant.attachmentScope);
    if (!grant) refused();
    return grant.root;
  };
  const pinProject = (dir: string) => {
    const root = registeredRoot(dir);
    return pinImportProjectDirectory(root, () => assertProjectRootSync(registeredRoot(dir)));
  };
  const pinProjectAutomation = (dir: string, authorize: () => void = assertReply) => {
    authorize();
    const grant = readAtResourceRootGrants([dir]).find(grant => !grant.attachmentScope);
    if (grant) return pinImportProjectDirectory(grant.root, () => {
      authorize();
      assertProjectRootSync(registeredRoot(dir));
    });
    return pinOwnBuddyWorkspace(dir, authorize);
  };

  function pinOwnBuddyWorkspace(dir: string, authorize: () => void): ProjectOperationResource {
    authorize();
    const botId = teammateFolderOfProjectPath(dir);
    if (!botId) refused();
    if (path.resolve(teammateWorkspaceDir(ownerScopedUserDataPath(), botId)) !== path.resolve(dir)) refused();
    const active = () => {
      const row = getDbClient().drizzle
        .select({ id: botProfiles.id, status: botProfiles.status })
        .from(botProfiles)
        .all()
        .find(profile => profile.id === botId);
      return row && (row.status === 'active' || row.status === 'error');
    };
    if (!active()) refused();
    const identity = captureProjectRootSync(dir);
    return pinImportProjectDirectory(identity, () => {
      authorize();
      assertProjectRootSync(identity);
      if (!active()) refused();
    });
  }
  function bindAttachment(file: string) {
    const write = capture().lease.assertCurrent;
    write();
    if (!path.isAbsolute(file) || path.resolve(file) !== file) refused();
    const parent = path.dirname(file);
    const ancestors: string[] = [];
    for (let dir = parent; dir !== path.dirname(dir); dir = path.dirname(dir)) ancestors.push(dir);
    const grant = readAtResourceRootGrants(ancestors).find(entry => !entry.attachmentScope);
    if (!grant) refused();
    assertProjectRootSync(grant.root);
    const pin = pinDirectory(grant.root.canonical, parent);
    try {
      const name = path.join(pin.path, path.basename(file));
      const original = fs.lstatSync(name, { bigint: true });
      const checkedPath = () => {
        write();
        assertProjectRootSync(registeredRoot(grant.project));
        assertProjectRootSync(grant.root);
        const directory = fs.lstatSync(parent, { bigint: true });
        const current = fs.lstatSync(name, { bigint: true });
        if (fs.realpathSync.native(parent) !== parent || directory.dev !== pin.stat.dev || directory.ino !== pin.stat.ino ||
            !current.isFile() || current.nlink !== 1n || !current.ino || current.dev !== original.dev ||
            current.ino !== original.ino || current.ctimeNs !== original.ctimeNs) refused();
        return name;
      };
      checkedPath();
      return { path: checkedPath, close: pin.close };
    } catch (error) { pin.close(); throw error; }
  }
  const profile = lease.profile;
  const profileIdentity = fs.lstatSync(profile, { bigint: true });
  const ownerDirectory = ownerScopedPath(profile, owner.dataOwnerId);
  const lockRoot = path.join(ownerDirectory, 'project-operation-locks');
  function assertProfile() {
    assertReply();
    const current = fs.lstatSync(profile, { bigint: true });
    if (!current.isDirectory() || !profileIdentity.ino || current.dev !== profileIdentity.dev || current.ino !== profileIdentity.ino) refused();
  }
  function ensureDirectory(parent: string, directory: string) {
    const pin = pinDirectory(profile, parent, { allowChildChanges: true });
    try {
      capture().lease.assertCurrent();
      const name = path.join(pin.path, path.basename(directory));
      if (!fs.lstatSync(name, { bigint: true, throwIfNoEntry: false })) {
        try { fs.mkdirSync(name, { mode: 0o700 }); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      if (!fs.lstatSync(name, { bigint: true }).isDirectory()) refused();
    } finally { pin.close(); }
  }
  assertProfile();
  for (const directory of [path.dirname(ownerDirectory), ownerDirectory, lockRoot]) {
    ensureDirectory(path.dirname(directory), directory);
  }
  const importsRoot = ownerScopedPath(profile, owner.dataOwnerId, 'session-imports');
  function pinImport(directory: string): ProjectOperationResource {
    assertProfile();
    if (directory !== profile) refused();
    const directories = new Map<string, ReturnType<typeof pinDirectory>>();
    function verify() {
      assertProfile();
      for (const [name, pin] of directories) {
        const current = fs.lstatSync(name, { bigint: true });
        if (!current.isDirectory() || !current.ino || current.dev !== pin.stat.dev || current.ino !== pin.stat.ino) refused();
      }
    }
    return { identity: profileIdentity.dev + ':' + profileIdentity.ino, assertCurrent: verify, pathFor(file) {
      verify();
      if (!path.isAbsolute(file) || path.resolve(file) !== file) refused();
      const relative = (root: string) => path.relative(root, file).split(path.sep).join('/');
      const receipt = relative(importsRoot);
      const codex = relative(path.join(profile, 'codex-home'));
      const pi = relative(path.join(profile, 'pi-agent-home', 'sessions', 'imported'));
      const claude = relative(resolveClaudeProjectsRoot());
      if (receipt !== '' && !/^[\w-]+\.json$/.test(receipt) &&
          !/^(?:state_\d+\.sqlite|session_index\.jsonl|sessions|(?:archived_sessions|sessions)\/(?:[\w-]+\/)*[\w.-]+\.jsonl)$/.test(codex) &&
          !/^[0-9a-f-]{36}\.jsonl$/.test(pi) && !/^[^./][^/]*\/[0-9a-f-]{36}(?:\.jsonl|\/.+)$/.test(claude)) refused();
      let parent = path.dirname(file);
      while (!fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })) parent = path.dirname(parent);
      const pin = directories.get(parent) ?? pinDirectory(path.parse(parent).root, parent, { allowChildChanges: true });
      directories.set(parent, pin);
      const anchored = path.join(pin.path, path.relative(parent, file));
      if (fs.lstatSync(anchored, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) refused();
      verify();
      return anchored;
    }, close() { for (const pin of directories.values()) pin.close(); directories.clear(); } };
  }
  const operations = createImportProjectOperations({ profileDir: profile, lockRoot, capture, pin: pinProject,
    pinProjectAutomation: dir => pinProjectAutomation(dir), pinGit: pinProject, pinImport, bindAttachment });
  let releaseScheduler: (() => void) | undefined;
  return {
    ...operations,
    sessionImport(services: HostImportRuntimePorts) {
      return operations.sessionImport(createHostImportRuntime(profile, assertReply, services), undefined, profile);
    },
    projectAutomation(deps: Parameters<typeof operations.projectAutomation>[0]) {
      const loader = operations.projectAutomation(deps);
      releaseScheduler?.();
      releaseScheduler = bindProjectDispatch(deps.scheduler, directory => {
        const write = capture().lease.assertCurrent;
        write();
        return pinProjectAutomation(directory, write);
      });
      return loader;
    },
    async drain() {
      releaseScheduler?.();
      await operations.drain();
    },
  };
}
