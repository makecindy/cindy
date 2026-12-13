import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
} from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { GitRunError } from '../../../desktop/src/main/git-review/gitRunner.js';
import { reserveNewProject } from '../../../desktop/src/main/projectCreation.js';
import {
  abortAllProjectImports,
  resetProjectImportsForTests,
  startAsyncProjectImport,
} from '../../../desktop/src/main/projectImportCore.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import {
  detachHostProjectImportsBridgeForTests,
  projectImportsAssembly,
} from './project-imports.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('projectImportsAssembly serves list/cancel/dismiss, checks holds, and keeps push subscriptions alive across account switches', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-host-imports-')));
  const profileDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-host-imports-profile-')));
  configureUserDataDir(profileDir);
  const events: Array<Record<string, unknown>> = [];
  let onRegisteredEvent: (() => void) | null = null;
  const ownerStopListeners: Array<() => void> = [];
  let held = false;

  t.after(async () => {
    detachHostProjectImportsBridgeForTests();
    await abortAllProjectImports();
    resetProjectImportsForTests();
    commitVolatileAppSession('signed-out', null, true);
    await rm(root, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });

  commitVolatileAppSession('cloud', 'owner-a', true);
  let ownerStamp = getActiveDataOwnerPushStamp();
  let boundaryPending = false;

  const ctx = testAssemblyContext({
    eventHub: {
      publish(event: Record<string, unknown>) {
        events.push(event);
        if (event.type === 'project_aliases_changed') {
          onRegisteredEvent?.();
        }
      },
    },
    localDbAdmission: {
      readOwnerStamp: () => ownerStamp,
      isOwnerBoundaryPending: () => boundaryPending,
      profileHoldGeneration: () => 0,
      assertWritable: () => {
        if (held) throw new Error('PROFILE_HELD');
      },
    },
    projectImports: {
      onOwnerStop(listener: () => void) {
        ownerStopListeners.push(listener);
        return () => {};
      },
    },
  });

  const handlers = projectImportsAssembly.bind(ctx);
  assert.equal(ownerStopListeners.length, 1);

  const reservedA = await reserveNewProject(
    { name: 'RepoA', repositoryUrl: 'https://github.com/org/repo-a' },
    () => {},
    { root: async () => root, git: (async () => ({ stdout: '', stderr: '', exitCode: 0 })) as never, github: async () => '/tools/gh' },
  );
  const gateA = deferred<{ stdout: string; stderr: string; exitCode: number }>();
  const jobA = startAsyncProjectImport({
    owner: ownerStamp,
    reserved: reservedA,
    name: 'RepoA',
    assertBackgroundCurrent: () => {},
    finalize: async () => ({ createdProjectKey: `local:${reservedA.directory}` }),
    deps: {
      git: (async (args: readonly string[], options?: { signal?: AbortSignal }) => {
        await writeFile(path.join(reservedA.directory, 'partial-a'), 'data');
        return new Promise((res, rej) => {
          const onAbort = () =>
            rej(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' }));
          if (options?.signal?.aborted) {
            onAbort();
            return;
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          void gateA.promise.then(res, rej);
        });
      }) as never,
    },
  });

  const makeCall = (owner = ownerStamp) =>
    ({ owner, signal: new AbortController().signal }) as never;

  held = true;
  const listedWhileHeld = await handlers[PROJECT_IMPORTS_LIST_CHANNEL]([], makeCall());
  assert.equal(Array.isArray(listedWhileHeld), true);
  assert.equal((listedWhileHeld as Array<{ id: string }>)[0]?.id, jobA.id);
  await assert.rejects(
    async () => handlers[PROJECT_IMPORTS_CANCEL_CHANNEL]([{ importId: jobA.id, ...ownerStamp }], makeCall()),
    /PROFILE_HELD/,
  );
  await assert.rejects(
    async () => handlers[PROJECT_IMPORTS_DISMISS_CHANNEL]([{ importId: jobA.id, ...ownerStamp }], makeCall()),
    /PROFILE_HELD/,
  );
  held = false;

  await assert.rejects(
    async () =>
      handlers[PROJECT_IMPORTS_CANCEL_CHANNEL](
        [{ importId: jobA.id, dataOwnerId: 'wrong-owner', ownerGeneration: ownerStamp.ownerGeneration }],
        makeCall({ dataOwnerId: 'wrong-owner', ownerGeneration: ownerStamp.ownerGeneration }),
      ),
    /OWNER_CHANGED/,
  );

  events.length = 0;
  for (const listener of ownerStopListeners) listener();
  await abortAllProjectImports();
  assert.deepEqual(await readdir(root), []);

  commitVolatileAppSession('cloud', 'owner-b', true);
  ownerStamp = getActiveDataOwnerPushStamp();
  events.length = 0;

  const reservedB = await reserveNewProject(
    { name: 'RepoB', repositoryUrl: 'https://github.com/org/repo-b' },
    () => {},
    { root: async () => root, git: (async () => ({ stdout: '', stderr: '', exitCode: 0 })) as never, github: async () => '/tools/gh' },
  );
  const gateB = deferred<{ stdout: string; stderr: string; exitCode: number }>();
  const jobB = startAsyncProjectImport({
    owner: ownerStamp,
    reserved: reservedB,
    name: 'RepoB',
    assertBackgroundCurrent: () => {},
    finalize: async () => ({ createdProjectKey: `local:${reservedB.directory}` }),
    deps: {
      git: (async () => gateB.promise) as never,
    },
  });

  assert.equal(
    events.some(
      (event) =>
        event.type === 'plugin_push' &&
        event.channel === PROJECT_IMPORTS_CHANGED_CHANNEL &&
        (event.ownerStamp as { dataOwnerId?: string } | undefined)?.dataOwnerId === ownerStamp.dataOwnerId,
    ),
    true,
    'expected plugin_push for Owner B after account switch',
  );

  const registeredGate = deferred<void>();
  onRegisteredEvent = () => registeredGate.resolve();
  gateB.resolve({ stdout: '', stderr: '', exitCode: 0 });
  await registeredGate.promise;
  onRegisteredEvent = null;
  assert.equal(
    events.some((event) => event.type === 'project_aliases_changed' && event.catalogChanged === true),
    true,
    'expected project_aliases_changed for Owner B after account switch',
  );

  const dismissRes = await handlers[PROJECT_IMPORTS_DISMISS_CHANNEL](
    [{ importId: jobB.id, ...ownerStamp }],
    makeCall(),
  );
  assert.deepEqual(dismissRes, { ok: true });
  assert.deepEqual(await handlers[PROJECT_IMPORTS_LIST_CHANNEL]([], makeCall()), []);
});
