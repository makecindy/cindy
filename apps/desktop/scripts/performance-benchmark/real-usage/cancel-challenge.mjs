import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { processReceipt } from '../suite-package.mjs';
import { publishFile } from '../suite-deliveries.mjs';
import { readEngineWindow, waitForEngineReceipt } from './engine-workload-evidence.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const quote = value => "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
const TIMEOUT_MS = 15000;

export function selectCancelChallenge(sceneId, { engine, outcome }, requested) {
  if (sceneId !== 'terminal-claude-code-cancel' || engine !== 'claude-code' || outcome !== 'cancel') return null;
  const kind = requested ?? 'owned-tool-wait-v1';
  assert(['owned-tool-wait-v1', 'sdk-input-accepted-active-v1'].includes(kind), 'Unknown Claude cancel workload');
  return { kind, source: requested == null ? 'registered-claude-cancel-default' : 'explicit-cancel-challenge' };
}

/** Separate supplement: real SDK queue acceptance, not first visible output. */
export function createSdkAcceptedCancelChallenge({ directory, query, save, readEvents, timing = {}, source = 'explicit-cancel-challenge' }) {
  const kind = 'sdk-input-accepted-active-v1', now = timing.now ?? (() => performance.now());
  const stats = { bytesRead: 0, filesRead: 0, reads: 0, readDurationMs: 0 };
  let baseline, promptHash;
  const key = row => JSON.stringify([row.processInstanceId, row.attributes?.producerId, row.clockDomain, row.sequence]);
  const read = async () => {
    const started = now(); stats.reads++;
    try { return await (readEvents ? readEvents(stats) : readEngineWindow(directory, { ...query, readStats: stats })); }
    finally { stats.readDurationMs += Math.max(0, now() - started); }
  };
  const inScope = row => row.runId === query.runId && row.buildId === query.buildId
    && row.scenarioId === query.scenarioId
    && row.processRole === 'main' && row.processInstanceId === query.processInstanceId
    && row.clockDomain === `monotonic:${query.processInstanceId}`
    && row.attributes?.producerId === `engine:${query.processInstanceId}`
    && row.attributes?.operationWindowId === query.windowId && row.attributes?.captureWindowId === query.windowId;
  const uiActive = async page => page.evaluate(expected => ({
    sameOwner: location.hash.match(/\/(?:cc-agent|bots\/[^/]+\/session)\/([a-f\d-]{36})/)?.[1] === expected,
    terminal: window.__s2Live.signals.length > 0,
  }), query.sid);
  const finish = (ready, reason, poll, event) => {
    save('cancel-sdk-trigger', { supplementaryScope: kind, ownerSessionId: query.sid,
      ready, reason, poll, observer: { ...stats, boundary: 'driver-local-window-jsonl-read' },
      // Registered SDK event only; retain actual owner/clock/hash, never paths or text.
      dispatch: event ? { ...Object.fromEntries(['eventName','source','runId','buildId','scenarioId','processRole',
        'processInstanceId','clockDomain','monotonicMs','sequence','operationId','attemptId'].map(k => [k, event[k]])),
        attributes: Object.fromEntries(['engine','boundary','ownerSessionId','sourceInputSha256','sourceInputMissingReason',
          'dispatchedTextSha256','nativeInputIdSha256','nativeSessionIdSha256','operationWindowId','captureWindowId','producerId']
          .map(k => [k, event.attributes[k]])) } : null });
    return ready;
  };
  return {
    kind, source,
    async beforeDispatch({ sid, promptSha256 }) {
      if (sid !== query.sid || !/^[a-f0-9]{64}$/.test(promptSha256)
        || !['runId','buildId','scenarioId','windowId','processInstanceId','sid'].every(k => typeof query[k] === 'string' && query[k]))
        return finish(false, 'invalid-dispatch-scope', null);
      try { baseline = new Set((await read()).map(key)); promptHash = promptSha256; return true; }
      catch { return finish(false, 'baseline-unavailable', null); }
    },
    async waitForActive({ page, sid, deadline }) {
      if (!baseline || sid !== query.sid) return finish(false, 'baseline-unavailable', null);
      let observed;
      try {
        observed = await waitForEngineReceipt(async () => {
          if (now() >= deadline) return { rejected: 'original-deadline-expired' };
          const ui = await uiActive(page);
          if (!ui.sameOwner || ui.terminal) return { rejected: 'owner-changed-or-terminal' };
          const events = await read();
          const candidates = events.filter(e => inScope(e) && e.eventName === 'request.input-dispatch'
            && e.source === 'claude.sdk-input' && e.attributes?.engine === 'claude-code'
            && e.attributes?.boundary === 'sdk-accepted-user-input-not-http'
            && e.attributes?.ownerSessionId === sid && e.attributes?.sourceInputSha256 === promptHash
            && e.attributes?.sourceInputMissingReason === null && !baseline.has(key(e))
            && Number.isSafeInteger(e.sequence) && Number.isFinite(e.monotonicMs)
            && typeof e.operationId === 'string' && e.operationId && typeof e.attemptId === 'string' && e.attemptId
            && ['sourceInputSha256','dispatchedTextSha256','nativeInputIdSha256','nativeSessionIdSha256'].every(k => /^[a-f0-9]{64}$/.test(e.attributes[k] ?? '')));
          if (candidates.length > 1) return { rejected: 'multiple-new-dispatches' };
          if (!candidates.length) return {};
          const event = candidates[0];
          if (events.some(e => inScope(e) && e.eventName === 'turn.product-terminal'
            && e.operationId === event.operationId && e.attemptId === event.attemptId)) return { rejected: 'sdk-terminal-already-present' };
          return { event };
        }, { complete: value => Boolean(value.event || value.rejected) }, timing);
      } catch { return finish(false, 'sdk-read-unavailable', null); }
      if (!observed.value?.event) return finish(false, observed.value?.rejected ?? 'dispatch-not-observed', observed.receipt);
      const stop = page.locator('[data-chat-input-root]').getByRole('button', { name: /停止|中止|打断/ });
      if (await stop.count() !== 1 || !await stop.isVisible() || !await stop.isEnabled())
        return finish(false, 'stop-control-not-active', observed.receipt);
      const ui = await uiActive(page);
      if (!ui.sameOwner || ui.terminal || now() >= deadline) return finish(false, 'activity-ended-before-stop', observed.receipt);
      return finish(true, null, observed.receipt, observed.value.event);
    },
  };
}

// The emitted standalone helper and unit test execute this same function. It
// owns no children/network and writes only fixed names under its own directory.
export function runOwnedWait({ identity, pid, write, revoked, schedule, now, monotonic = now, exit }) {
  if (revoked()) return exit();
  const started = now(), tickStarted = monotonic();
  write('started.json', { ...identity, pid, startedUnixMs: started, durationMs: 15000 });
  const tick = () => {
    const reason = revoked() ? 'driver-cleanup' : monotonic() - tickStarted >= 15000 ? 'completed' : null;
    if (!reason) return schedule(tick, 100);
    write('closed.json', { ...identity, pid, reason, finishedUnixMs: now() });
    exit();
  };
  schedule(tick, 100);
}

export function matchingCancelTool(events) {
  const starts = [...new Set(events.filter(e => e.type === 'tool_use' && e.ownedChallengeMatch === true).map(e => e.id))];
  return starts.length === 1 && !events.some(e => e.id === starts[0] && e.type !== 'tool_use') ? starts[0] : null;
}

/** Claude launches an owned local helper through its real Bash tool. */
export async function createOwnedCancelChallenge({ directory, sid, attemptId, save, source = 'explicit-cancel-challenge',
  readProcess = processReceipt, alive = pid => {
    try { process.kill(pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; throw e; }
  }, sleep = delay, now = () => performance.now() }) {
  assert(sid && attemptId, 'Cancel challenge requires an owned attempt');
  await mkdir(directory, { recursive: true });
  const dir = await mkdtemp(path.join(directory, 'cancel-wait-'));
  const ownedDirectory = await realpath(dir);
  const nonce = randomUUID();
  const identity = { ownerSessionId: sid, attemptId, nonceSha256: hash(nonce) };
  const file = path.join(dir, 'wait.cjs');
  const code = `'use strict';\nconst fs=require('node:fs'),path=require('node:path');\n` +
    `if(process.argv[2]!==${JSON.stringify(nonce)})process.exit(2);\n` +
    `const run=${runOwnedWait.toString()};\nrun({identity:${JSON.stringify(identity)},pid:process.pid,` +
    `write:(name,row)=>fs.writeFileSync(path.join(__dirname,name),JSON.stringify(row),{flag:'wx'}),` +
    `revoked:()=>fs.existsSync(path.join(__dirname,'revoked.json')),schedule:setTimeout,now:Date.now,monotonic:()=>performance.now(),exit:()=>process.exit(0)});\n`;
  await writeFile(file, code, { flag: 'wx' });
  const command = `${quote(process.execPath)} ${quote(file)} ${nonce}`;
  const marker = randomUUID().replaceAll('-', '');
  const prompt = `第一段只原样输出这个完整字符串：${marker}。然后立即调用一次Bash工具，前台运行以下完整命令，不修改命令、不后台运行，不读写其它文件：\n${command}\n该命令仅在本次专用目录等待15秒并自行退出；在工具结束前不要给出最终回答，结束后只说完成。`;
  let processIdentity = null, startReceipt = null, activeToolUseId = null, finalizePromise;
  const read = async name => {
    try {
      const target = path.join(dir, name), metadata = await lstat(target);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 2048) return null;
      const value = await readFile(target);
      if (value.length > 2048) return null;
      const row = JSON.parse(value);
      return Object.entries(identity).every(([key, val]) => row[key] === val) ? row : null;
    } catch { return null; }
  };
  const verify = async row => {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || row.durationMs !== TIMEOUT_MS || !Number.isFinite(row.startedUnixMs)) return null;
    const raw = await readProcess(row.pid);
    if (path.resolve(raw.exe).toLowerCase() !== path.resolve(process.execPath).toLowerCase()
      || (!raw.commandLine.includes(file.replaceAll('\\', '/')) && !raw.commandLine.includes(file))
      || !raw.commandLine.includes(nonce) || !Number.isFinite(Date.parse(raw.created))
      || Date.parse(raw.created) > row.startedUnixMs || hash(await readFile(file)) !== hash(code)) return null;
    return { pid: row.pid, createdUtc: raw.created, identitySource: 'OS PID+creation+exact owned helper command' };
  };
  const publishReceipts = async (call, root) => {
    const files = [];
    for (const name of ['started.json', 'closed.json', 'revoked.json']) {
      const target = path.join(dir, name);
      try {
        const directoryInfo = await lstat(dir);
        assert(directoryInfo.isDirectory() && !directoryInfo.isSymbolicLink() && await realpath(dir) === ownedDirectory);
        const info = await lstat(target);
        assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= 2048);
        assert(await realpath(target) === path.join(ownedDirectory, name));
        const raw = await readFile(target);
        assert(raw.length <= 2048);
        const row = JSON.parse(raw.toString('utf8'));
        assert(row && typeof row === 'object' && !Array.isArray(row));
        const keys = [...Object.keys(identity), ...(name === 'started.json' ? ['pid', 'startedUnixMs', 'durationMs']
          : name === 'closed.json' ? ['pid', 'reason', 'finishedUnixMs'] : [])];
        assert(Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)));
        assert(Object.entries(identity).every(([key, value]) => row[key] === value));
        // The emitted helper writes this exact compact encoding; reject duplicate
        // keys/extra content rather than copying values the parsed schema hides.
        assert(raw.toString('utf8') === JSON.stringify(row));
        if (name !== 'revoked.json') assert(Number.isSafeInteger(row.pid) && row.pid > 0);
        if (name === 'started.json') assert(Number.isFinite(row.startedUnixMs) && row.startedUnixMs > 0 && row.durationMs === TIMEOUT_MS);
        if (name === 'closed.json') assert(Number.isFinite(row.finishedUnixMs) && row.finishedUnixMs > 0 && ['completed', 'driver-cleanup'].includes(row.reason));
        await publishFile(call, root, target);
        files.push({ name, status: 'published', sha256: hash(raw), bytes: raw.length });
      } catch (error) {
        files.push({ name, status: error.code === 'ENOENT' ? 'missing' : 'rejected',
          reason: error.code === 'ENOENT' ? 'not-created' : 'owned-receipt-validation-or-publication-failed' });
      }
    }
    save('cancel-challenge-registration', { ...identity, files });
  };
  save('cancel-challenge', { kind: 'owned-tool-wait-v1', source, ...identity, durationMs: TIMEOUT_MS,
    helperScope: 'one local Node wait; no network or subprocesses',
    helperSha256: hash(code), commandSha256: hash(command), promptSha256: hash(prompt),
    defaultChallenge: source === 'registered-claude-cancel-default' });

  return {
    marker, prompt, command, files: [file], kind: 'owned-tool-wait-v1', source,
    async waitForActive({ page, deadline }) {
      let reason = 'challenge-not-started';
      const beforeDeadline = async action => {
        let timer;
        try {
          return await Promise.race([action(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Cancel challenge deadline')), Math.max(1, deadline - now()));
          })]);
        } finally { clearTimeout(timer); }
      };
      while (now() < deadline) {
        const snapshot = () => page.evaluate(() => ({
          markerVisible: window.__foregroundTurnReply.domSeen(), terminal: window.__s2Live.signals.length > 0,
          tools: window.__usageToolEvents,
          sid: location.hash.match(/\/(?:cc-agent|bots\/[^/]+\/session)\/([a-f\d-]{36})/)?.[1],
        }));
        const ui = await snapshot();
        if (ui.sid !== sid || ui.terminal) { reason = 'owner-changed-or-terminal'; break; }
        const toolUseId = matchingCancelTool(ui.tools);
        const row = await read('started.json');
        if (ui.markerVisible && toolUseId && row) {
          startReceipt = row;
          if (!processIdentity) {
            try { processIdentity = await beforeDeadline(() => verify(row)); } catch { /* fixed reason below */ }
          }
          if (!processIdentity) { reason = 'helper-os-identity-unavailable'; break; }
          if (await read('closed.json')) { reason = 'helper-completed-before-stop'; break; }
          if (now() >= deadline || !alive(row.pid)) { reason = 'helper-not-active'; break; }
          const button = page.locator('[data-chat-input-root]').getByRole('button', { name: /停止|中止|打断/ });
          if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled()) { reason = 'stop-control-not-active'; break; }
          const fresh = await snapshot();
          if (fresh.sid === sid && !fresh.terminal && fresh.markerVisible && matchingCancelTool(fresh.tools) === toolUseId
            && !await read('closed.json') && now() < deadline && alive(row.pid)) {
            activeToolUseId = toolUseId;
            save('cancel-challenge-trigger', { ...identity, ready: true, toolUseId, process: processIdentity,
              helperStartedUnixMs: row.startedUnixMs, helperCompleted: false, markerVisible: true, active: true });
            return true;
          }
          reason = 'activity-ended-before-stop'; break;
        }
        await sleep(Math.min(50, Math.max(1, deadline - now())));
      }
      save('cancel-challenge-trigger', { ...identity, ready: false, reason });
      return false;
    },
    finalize({ call, root } = {}) {
      // A late model launch must see revocation; never signal an unknown PID.
      return finalizePromise ??= (async () => {
        try {
        await writeFile(path.join(dir, 'revoked.json'), JSON.stringify(identity), { flag: 'wx' });
        const row = startReceipt ?? await read('started.json');
        let exited = null, reason = 'not-started-late-launch-revoked';
        if (row) {
          try { processIdentity ??= await verify(row); } catch { /* keep unavailable */ }
          const deadline = now() + 17000;
          while (now() < deadline) {
            try { if (!alive(row.pid)) { exited = true; break; } } catch { break; }
            await sleep(50);
          }
          if (exited !== true) exited = false;
          reason = exited ? 'owned-helper-exited' : 'owned-helper-exit-unconfirmed';
        }
        const closed = await read('closed.json');
        const receipt = { ...identity, activeToolUseId, released: Boolean(processIdentity && exited === true), exited, reason, process: processIdentity,
          lateLaunchRevoked: true, notStartedReceipt: !row,
          started: row ? { pid: row.pid, startedUnixMs: row.startedUnixMs, durationMs: row.durationMs } : null,
          closeReason: ['completed', 'driver-cleanup'].includes(closed?.reason) ? closed.reason : null, noProcessKill: true };
        save('cancel-challenge-cleanup', receipt);
        return receipt;
        } finally {
          if (call) await publishReceipts(call, root);
        }
      })();
    },
  };
}
