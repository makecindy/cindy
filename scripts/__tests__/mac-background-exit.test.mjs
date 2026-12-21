import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyBackgroundExit } from '../packaged-attach/upgrade/mac-background-exit.mjs';

const prefix = '2026-01-01 10:00:00.123 I  loginwindow[100:ab] [com.apple.launchservices:quitsupport] ';
const death = prefix + 'applicationDeath: app=0x0-0x1 "Cindy"';
const shell = death + ', has non-application coalition pids [ 23/bash, 24/sleep ], so this application stays in the running list.';
const kill = death + ' was foreground, and still had subordinate processes, and is not allowed by BTM so terminating its subordinates.';
const exit = prefix + 'applicationExited: app=0x0-0x1 "Cindy" pid=123, previously being tracked, has fully exited including subordinate processes.';

test('matches the observed shell, BTM termination and final exit for one launch', async () => {
  assert.equal(await classifyBackgroundExit([shell, kill, exit], '123'), 'btm-terminated-subordinates');
});

test('does not combine unrelated instances, reused PIDs or incomplete evidence', async () => {
  for (const lines of [
    [shell, kill.replace('0x0-0x1', '0x0-0x2'), exit],
    [shell, kill, exit.replace('pid=123', 'pid=1234')],
    [shell, kill, exit, shell, kill, exit],
    [shell, kill.replace('terminating its subordinates', "scheduling its subordinates' termination"), exit],
    [shell.replace('23/bash', '23/other'), kill, exit],
    [shell, kill],
    [kill, shell, exit],
    [],
  ]) assert.equal(await classifyBackgroundExit(lines, '123'), 'inconclusive');
});
