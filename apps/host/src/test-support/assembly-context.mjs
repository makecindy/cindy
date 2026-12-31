import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostProfile } from '../ipc-bindings/profile.ts';
import { createHostAssemblyContext } from '../assembly/context.ts';

let blockedProfileDir;

function unwritableProfileDir() {
  if (blockedProfileDir) return blockedProfileDir;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-assembly-ctx-'));
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'not-a-directory'), '');
  blockedProfileDir = path.join(root, 'not-a-directory', 'profile');
  return blockedProfileDir;
}

export function testAssemblyContext(sources = {}) {
  return createHostAssemblyContext({
    runtime: { owner: null },
    eventHub: { publish() {} },
    getGhostsIpcService: () => null,
    assertWritable: () => {
      throw new Error('testAssemblyContext: pass the admission the route uses to write through the assembly context');
    },
    profileHoldGeneration: () => 0,
    groupMessageEditor: () => null,
    peerInbox: () => null,
    providerUse: () => null,
    byok: () => null,
    goal: {
      getStatus() { throw new Error('No Goal runtime configured for this test'); },
      set() { throw new Error('No Goal runtime configured for this test'); },
    },
    waitForSessionError: () => { throw new Error('No session error store configured for this test'); },
    localDbAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable: () => { throw new Error('testAssemblyContext: localDbAdmission not configured'); },
    },
    companionProfile: {
      readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable() { throw new Error('No companion write admission configured for this test'); },
      async readEffectiveBotModelChain() { return []; },
      async resolveTaskModel() { return null; },
      async ensureExecutionAuthority() {},
      onProjectAliasesChanged() {},
      async closeSession() {},
      async insertMessage() { throw new Error('No companion message writer configured for this test'); },
      onChanged() {},
      log: { warn() {} },
    },
    botCreationDraft: {
      capture: () => null,
    },
    sessionReads: {
      startupResumeSummary: async () => { throw new Error('No startup resume configured for this test'); },
      resolveContextWindow: () => null,
    },
    github: {
      owner: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
      isBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      held: () => true,
      realm: () => 'global',
      deviceId: () => 'fixture-device',
      readGitlabToken: () => null,
      serverApi() { throw new Error('No GitHub server configured for this test'); },
      onHold() {},
      onOwnerStop() {},
    },
    projectImports: {
      onOwnerStop() {},
    },
    get profile() { return createHostProfile({
      account: () => null,
      readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }),
      profileHoldGeneration: () => 0,
      isOwnerBoundaryPending: () => false,
      assertWritable() { throw new Error('No profile write admission configured'); },
      fetch() { throw new Error('No profile network fixture configured'); },
      applyProfile() { throw new Error('No profile account configured'); },
      invalidateAccount() {},
    }); },
    ...sources,
    profileDir: sources.profileDir ?? unwritableProfileDir(),
  });
}
