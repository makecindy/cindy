import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { realpathSync, renameSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createScheduleHookExecutor } from './schedule-hook-executor.js';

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
      const doc = {};
      const execute = createScheduleHookExecutor({
        profileDir: profile, admission: () => ({ profile, assertCurrent() {
          assert.ok(authorized, 'lease retired');
        } }),
        capture(handle, id, requested, command) {
          if (handle !== doc || id !== session || requested !== cwd) return null;
          return { workingDir: cwd, scripts: [], command, assertCurrent() { assert.equal(session, id); } };
        },
      });
      const body = { targetSessionId: session, workingDir: cwd, command: 'cindy-node-script "fixture.cjs"', timeoutMs: 10_000 };
      if (change === 'document') {
        assert.throws(() => execute({}, body, new AbortController().signal));
        assert.equal(count, 0);
        continue;
      }
      const result = execute(doc, body, new AbortController().signal);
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
