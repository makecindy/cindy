import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostAssemblyContext } from '../assembly/context.ts';

let blockedProfileDir;

/**
 * A profile path under a regular file: any write through it, `mkdirSync(..., { recursive: true })`
 * included, fails whatever the permissions of the directories above.
 */
function unwritableProfileDir() {
  if (blockedProfileDir) return blockedProfileDir;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-assembly-ctx-'));
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'not-a-directory'), '');
  blockedProfileDir = path.join(root, 'not-a-directory', 'profile');
  return blockedProfileDir;
}

/**
 * The Host assembly context for tests that build production bindings. A test whose families write
 * or observe the hold passes the same admission its route uses and its private temporary profile.
 * The defaults make a write through an unset port fail: the profile sits under a regular file and
 * the admission refuses.
 */
export function testAssemblyContext(sources = {}) {
  return createHostAssemblyContext({
    runtime: { owner: null },
    eventHub: { publish() {} },
    assertWritable: () => {
      throw new Error('testAssemblyContext: pass the admission the route uses to write through the assembly context');
    },
    goal: {
      getStatus() { throw new Error('No Goal runtime configured for this test'); },
      set() { throw new Error('No Goal runtime configured for this test'); },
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
    ...sources,
    profileDir: sources.profileDir ?? unwritableProfileDir(),
  });
}
