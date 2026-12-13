import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { realpathSync, renameSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configurePreRunNodeScriptSpawner } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { createScheduleHookExecutor } from './schedule-hook-executor.js';

configurePreRunNodeScriptSpawner((script, cwd, env) => spawn(process.execPath, [script], {
  cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true, detached: process.platform !== 'win32',
}));

test('hook test binds the original session, script, directory and lease before launching Node', async () => {
  const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-hook-scope-')));
  const spawns = channel('child_process');
  let count = 0;
  const observe = () => { count++; };
  spawns.subscribe(observe);
  try {
    for (const change of ['none', 'script', 'directory', 'session', 'lease', 'document'] as const) {
      count = 0;
      const cwd = path.join(profile, change);
      await fs.mkdir(cwd);
      const script = path.join(cwd, 'fixture.cjs');
      const code = "process.stdout.write('CINDY_PRECHECK_OK')";
      await fs.writeFile(script, code);
      let authorized = true;
      let session = 'session-1';
      let checks = 0;
      const doc = {};
      const execute = createScheduleHookExecutor({
        profileDir: profile, admission: () => ({ profile, assertCurrent() {
          assert.ok(authorized, 'lease retired');
        } }),
        capture(handle, id, requested, command) {
          if (handle !== doc || id !== session || requested !== cwd) return null;
          return {
            workingDir: cwd,
            scripts: [],
            command,
            assertCurrent() {
              checks++;
              if (checks === 3) {
                if (change === 'script') {
                  renameSync(script, script + '.old');
                  writeFileSync(script, code);
                }
                if (change === 'directory') {
                  renameSync(cwd, cwd + '.old');
                  mkdirSync(cwd);
                  writeFileSync(script, code);
                }
                if (change === 'session') session = 'session-2';
                if (change === 'lease') authorized = false;
              }
              assert.equal(session, id);
            },
          };
        },
      });
      const body = { targetSessionId: session, workingDir: cwd, command: 'cindy-node-script "fixture.cjs"', timeoutMs: 10_000 };
      if (change === 'document') {
        assert.throws(() => execute({}, body, new AbortController().signal));
        assert.equal(count, 0);
        continue;
      }
      const result = execute(doc, body, new AbortController().signal);
      if (change === 'none') {
        const reply = await result;
        assert.equal(reply.status, 'passed');
        assert.equal(reply.checkSucceeded, true);
        assert.equal(count, 1);
      } else {
        const error = await result.then(() => null, error => error);
        assert.equal(count, 0, change + ' must prevent hook spawn');
        assert.ok(error instanceof Error, change);
      }
    }
  } finally {
    spawns.unsubscribe(observe);
    await fs.rm(profile, { recursive: true, force: true });
  }
});

test('hook test rejects retired scope on delivery, sanitizes aborted output, and rechecks synchronously at spawn', async () => {
  const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-hook-result-')));
  const spawns = channel('child_process');
  try {
    const cwd = path.join(profile, 'work');
    await fs.mkdir(cwd);
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as net.AddressInfo;
    const leakyScript = path.join(cwd, 'leaky.cjs');
    await fs.writeFile(
      leakyScript,
      `const net = require('node:net'); process.stdout.write('secret-stdout\\nCINDY_PRECHECK_OK\\n', () => process.stderr.write('secret-stderr\\n', () => { const s = net.connect(${port}, '127.0.0.1'); s.on('error', () => {}); s.unref(); })); setInterval(() => {}, 10000);`,
    );
    const quickScript = path.join(cwd, 'quick.cjs');
    await fs.writeFile(quickScript, "process.stdout.write('secret-pass\\nCINDY_PRECHECK_OK\\n'); process.stderr.write('secret-err\\n');");

    const doc = {};
    let session = 'session-1';
    let authorized = true;
    let checkCalls = 0;
    let atSpawnMutator: (() => void) | null = null;
    const execute = createScheduleHookExecutor({
      profileDir: profile,
      admission: () => ({ profile, assertCurrent() { assert.ok(authorized, 'lease retired'); } }),
      capture(handle, id, requested, command) {
        if (handle !== doc || id !== session || requested !== cwd) return null;
        return {
          workingDir: cwd,
          scripts: [],
          command,
          assertCurrent() {
            checkCalls++;
            if (checkCalls === 4) atSpawnMutator?.();
            assert.equal(session, id);
          },
        };
      },
    });

    const abortController = new AbortController();
    const ready = once(server, 'connection').then(([socket]) => {
      socket.destroy();
      abortController.abort();
    });
    try {
      const abortedPromise = execute(
        doc,
        { targetSessionId: session, workingDir: cwd, command: 'cindy-node-script "leaky.cjs"', timeoutMs: 10_000 },
        abortController.signal,
      );
      await ready;
      const aborted = await abortedPromise;
      assert.equal(aborted.status, 'aborted');
      assert.equal(aborted.aborted, true);
      assert.equal(aborted.stdout, '');
      assert.equal(aborted.stderr, '');
      assert.equal(aborted.stdoutTruncated, false);
      assert.equal(aborted.stderrTruncated, false);
      assert.equal('checkSucceeded' in aborted, false);
      assert.equal('prCheckDiagnosis' in aborted, false);
      assert.equal('nextCheckAt' in aborted, false);
    } finally {
      server.close();
    }

    for (const retireKind of ['lease', 'session'] as const) {
      authorized = true;
      session = 'session-1';
      checkCalls = 0;
      atSpawnMutator = null;
      const retireOnSpawn = () => {
        if (retireKind === 'lease') authorized = false;
        else session = 'session-2';
      };
      spawns.subscribe(retireOnSpawn);
      try {
        const outcome = await execute(
          doc,
          { targetSessionId: 'session-1', workingDir: cwd, command: 'cindy-node-script "quick.cjs"', timeoutMs: 10_000 },
          new AbortController().signal,
        ).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        assert.equal(outcome.ok, false, retireKind + ' retirement must reject result delivery');
      } finally {
        spawns.unsubscribe(retireOnSpawn);
      }
    }

    for (const raceKind of ['directory', 'script', 'lease'] as const) {
      authorized = true;
      session = 'session-1';
      checkCalls = 0;
      const raceDir = path.join(profile, 'race-' + raceKind);
      await fs.mkdir(raceDir);
      const raceScript = path.join(raceDir, 'race.cjs');
      const raceCode = "process.stdout.write('CINDY_PRECHECK_OK');";
      await fs.writeFile(raceScript, raceCode);
      let spawnCount = 0;
      const countSpawn = () => { spawnCount++; };
      spawns.subscribe(countSpawn);
      const raceExecute = createScheduleHookExecutor({
        profileDir: profile,
        admission: () => ({ profile, assertCurrent() { assert.ok(authorized, 'lease retired'); } }),
        capture(handle, id, requested, command) {
          if (handle !== doc || id !== session || requested !== raceDir) return null;
          return {
            workingDir: raceDir,
            scripts: [],
            command,
            assertCurrent() {
              checkCalls++;
              if (checkCalls === 4) {
                if (raceKind === 'directory') {
                  renameSync(raceDir, raceDir + '.old');
                  mkdirSync(raceDir);
                  writeFileSync(raceScript, raceCode);
                }
                if (raceKind === 'script') {
                  renameSync(raceScript, raceScript + '.old');
                  writeFileSync(raceScript, raceCode);
                }
                if (raceKind === 'lease') authorized = false;
              }
              assert.equal(session, id);
            },
          };
        },
      });
      try {
        const error = await raceExecute(
          doc,
          { targetSessionId: 'session-1', workingDir: raceDir, command: 'cindy-node-script "race.cjs"', timeoutMs: 10_000 },
          new AbortController().signal,
        ).then(() => null, caught => caught);
        assert.equal(spawnCount, 0, 'at-spawn ' + raceKind + ' race must prevent spawn');
        assert.ok(error instanceof Error, raceKind);
      } finally {
        spawns.unsubscribe(countSpawn);
      }
    }
  } finally {
    await fs.rm(profile, { recursive: true, force: true });
  }
});
