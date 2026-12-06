/*
 * Test value (engineering-conventions §3.2)
 * - Production entry and observable result: `createHostDeviceLink` over the real loopback relay
 *   (`startClassicDeviceLinkRelay`); an authorized same-account controller invokes all 4 file/path
 *   channels (`text-file:read-preview`, `fs:resolve-path`, `maker:scan-at-resources`,
 *   `file-browser:remote-op`) plus `fs-watch:<workdir>` subscribe/unsubscribe, observing exact
 *   Desktop-compatible wire payloads, security rejections, oversize/gzip negotiation, and
 *   coexistence plan A profile-hold write refusal.
 * - Bug/rule basis: architecture-invariants §5 requires both Desktop and Node Host launchers to
 *   wire shared business cores; previously these 4 allowlisted channels returned NOT_FOUND on Host.
 * - Existing coverage gap: Desktop `deviceOp.test.ts` / `pathResolver.test.ts` / `text-file-preview.test.ts`
 *   do not exercise the Node Host `createHostDeviceLink` assembly, Host `caps` flags (no OSS/dirExport),
 *   `fs-watch` graceful no-op, or `profileHold` write refusal on `file-browser:remote-op`.
 * - Minimal failing input: invoking each of the 4 channels against `createHostDeviceLink` before
 *   wiring fails with NOT_FOUND; mutating ops during a profile hold must fail with
 *   `HOST_PROFILE_IN_USE_BY_DESKTOP` while reads stay allowed.
 * - Tier: integration (real loopback relay + temporary profile/workdir under os.tmpdir()); runs in ~1s.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import {
  DeviceLinkClient,
  FILE_BROWSER_REMOTE_OP_CHANNEL,
  PROTOCOL_VERSION,
} from '@cindy/device-link';
import { createHostDeviceLink } from './device-link.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, botSessionLinks, botProfiles } from '../../desktop/src/main/localDb/schema.ts';
import {
  TEXT_PREVIEW_INLINE_LIMIT_MB,
  TEXT_PREVIEW_MAX_BYTES,
} from '../../desktop/src/main/text-file-preview.ts';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

// Event-driven online wait avoids timer polling while bounding hangs.
const waitUntilOnline = (host, controller, onlineListeners) =>
  new Promise((resolve, reject) => {
    const isOnline = () => host.state().status === 'online' && controller.getStatus() === 'online';
    if (isOnline()) return resolve();
    // real-wait: fail-safe deadline guard for loopback relay WebSocket handshake
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Host file-ops test condition'));
    }, 5000);
    const check = () => {
      if (!isOnline()) return;
      cleanup();
      resolve();
    };
    const offController = controller.onStatusChange(check);
    const cleanup = () => {
      clearTimeout(timer);
      onlineListeners.delete(check);
      offController();
    };
    onlineListeners.add(check);
    check();
  });

function canCreateSymlink(dir) {
  const target = path.join(dir, '.symlink-probe-target');
  const link = path.join(dir, '.symlink-probe-link');
  try {
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(target, { force: true });
  }
}

function canCreateFifo(dir) {
  if (process.platform === 'win32') return false;
  const probe = path.join(dir, '.fifo-probe');
  try {
    execFileSync('mkfifo', [probe], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

test('Node Host Device Link wires file, path, @-resource, and file-browser channels with security and hold boundaries', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-file-ops-'));
  const profile = path.join(sandbox, 'profile');
  const workdir = path.join(sandbox, 'workspace');
  const outsideFile = path.join(sandbox, 'outside-secret.txt');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(workdir, 'packages', 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(workdir, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(outsideFile, 'do-not-read-outside');
  const previewFile = path.join(workdir, 'hello.txt');
  fs.writeFileSync(previewFile, 'Hello Host Preview\n第二行');
  const nestedFile = path.join(workdir, 'packages', 'app', 'src', 'UniqueTarget.ts');
  fs.writeFileSync(nestedFile, 'export const ok = true;\n');
  const agentMd = path.join(workdir, '.claude', 'agents', 'reviewer.md');
  fs.writeFileSync(agentMd, '---\ndescription: Code reviewer\n---\nReview changes.\n');

  const symlinkSupported = canCreateSymlink(sandbox);
  const fifoSupported = canCreateFifo(sandbox);

  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'host-file-ops-owner' });
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    const columns = Object.values(getTableColumns(table)).map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'host-file-ops-owner');

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'controller'] });
  let held = null;
  let activeMaker = {
    async scanAtResources(_kind, opts) {
      return {
        items: [
          { type: 'file', name: 'hello.txt', relPath: 'hello.txt' },
          { type: 'file', name: 'reviewer.md', relPath: '.claude/agents/reviewer.md' },
        ].filter((item) => !opts.query || item.name.includes(opts.query)),
        truncated: false,
      };
    },
    async listCustomizations() {
      return {
        items: [
          {
            engine: 'claude-code',
            kind: 'agent',
            scope: 'project',
            name: 'reviewer',
            description: 'Code reviewer',
            absolutePath: agentMd,
            enabled: true,
          },
        ],
        errors: [],
      };
    },
  };

  const onlineListeners = new Set();
  const notifyOnlineCheck = () => {
    for (const listener of [...onlineListeners]) listener();
  };
  const createTrackedWebSocket = async (url, headers) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => queueMicrotask(notifyOnlineCheck));
    ws.on('message', () => queueMicrotask(notifyOnlineCheck));
    return ws;
  };

  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    isBusyForProjectArchive: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({ generation: 0 }),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    subscribe: () => () => {},
    disableShareAvailability: async () => {},
    profileHold: () => held,
    fileOps: {
      getMaker: () => activeMaker,
      getRipgrepBinaryPath: () => path.join(sandbox, 'nonexistent-rg'),
    },
    createWebSocket: createTrackedWebSocket,
  });

  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-controller',
    getHello: () => ({ platform: 'darwin', deviceName: 'controller', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: createTrackedWebSocket,
  });

  t.after(async () => {
    controller.stop();
    await host.stop();
    await relay.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  await host.setEnabled(true);
  controller.start();
  await waitUntilOnline(host, controller, onlineListeners);
  await controller.openLink('host', {
    controllerName: 'controller',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
  });

  const invoke = (channel, args) => controller.invoke('host', { channel, args });

  // 1. text-file:read-preview
  await t.test('text-file:read-preview reads allowed files and enforces path/size/transfer boundaries', async () => {
    const ok = await invoke('text-file:read-preview', [{ filePath: previewFile }]);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(ok.result, {
      success: true,
      data: 'Hello Host Preview\n第二行',
      size: Buffer.byteLength('Hello Host Preview\n第二行', 'utf8'),
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });

    const rel = await invoke('text-file:read-preview', [{ filePath: 'relative/file.txt' }]);
    assert.equal(rel.ok, true);
    assert.equal(rel.result.success, false);
    assert.equal(rel.result.reason, 'forbidden');

    const systemPath =
      process.platform === 'win32'
        ? path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
        : '/etc/hosts';
    const sys = await invoke('text-file:read-preview', [{ filePath: systemPath }]);
    assert.equal(sys.ok, true);
    assert.equal(sys.result.success, false);
    assert.equal(sys.result.reason, 'forbidden');

    if (symlinkSupported && process.platform !== 'win32' && fs.existsSync('/etc/hosts')) {
      const evilLink = path.join(workdir, 'link-to-system.txt');
      fs.symlinkSync('/etc/hosts', evilLink);
      const symRes = await invoke('text-file:read-preview', [{ filePath: evilLink }]);
      assert.equal(symRes.ok, true);
      assert.equal(symRes.result.success, false);
      assert.equal(symRes.result.reason, 'forbidden');
      fs.rmSync(evilLink, { force: true });
    }

    // Non-regular files (directory and writerless FIFO) are rejected promptly without hanging.
    const dirRes = await invoke('text-file:read-preview', [{ filePath: workdir }]);
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.result.success, false);
    assert.equal(dirRes.result.reason, 'read_failed');

    if (fifoSupported) {
      const fifoPath = path.join(workdir, 'writerless.fifo');
      execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
      try {
        const fifoRes = await invoke('text-file:read-preview', [{ filePath: fifoPath }]);
        assert.equal(fifoRes.ok, true);
        assert.equal(fifoRes.result.success, false);
        assert.equal(fifoRes.result.reason, 'read_failed');
      } finally {
        fs.rmSync(fifoPath, { force: true });
      }
    }

    const missing = await invoke('text-file:read-preview', [{ filePath: path.join(workdir, 'nope.txt') }]);
    assert.equal(missing.ok, true);
    assert.equal(missing.result.success, false);
    assert.equal(missing.result.reason, 'not_found');

    // Oversize (> 10 MiB): rejected via stat without reading full file.
    const hugeFile = path.join(workdir, 'huge.txt');
    const fh = fs.openSync(hugeFile, 'w');
    try {
      fs.ftruncateSync(fh, TEXT_PREVIEW_MAX_BYTES + 1);
    } finally {
      fs.closeSync(fh);
    }
    const oversize = await invoke('text-file:read-preview', [{ filePath: hugeFile }]);
    assert.equal(oversize.ok, true);
    assert.deepEqual(oversize.result, {
      success: false,
      reason: 'oversize',
      size: TEXT_PREVIEW_MAX_BYTES + 1,
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });
    fs.rmSync(hugeFile, { force: true });

    // Over Host inline budget with allowFileTransfer: true -> returns structured oversize (never transferRequired).
    const mediumFile = path.join(workdir, 'medium-transfer.txt');
    fs.writeFileSync(mediumFile, 'a'.repeat(1_900_000));
    const transfer = await invoke('text-file:read-preview', [{ filePath: mediumFile, allowFileTransfer: true }]);
    assert.equal(transfer.ok, true);
    assert.deepEqual(transfer.result, {
      success: false,
      reason: 'oversize',
      size: 1_900_000,
      limitMb: TEXT_PREVIEW_INLINE_LIMIT_MB,
    });
    assert.equal('transferRequired' in transfer.result, false);
    fs.rmSync(mediumFile, { force: true });
  });

  // 2. fs:resolve-path
  await t.test('fs:resolve-path resolves direct files, directories, and nested workspace suffixes while blocking system paths', async () => {
    const direct = await invoke('fs:resolve-path', [{ href: 'hello.txt', workingDir: workdir }]);
    assert.equal(direct.ok, true, JSON.stringify(direct));
    assert.deepEqual(direct.result, {
      status: 'unique',
      candidates: [path.join(workdir, 'hello.txt')],
      kind: 'file',
    });

    const dirRes = await invoke('fs:resolve-path', [{ href: 'packages', workingDir: workdir }]);
    assert.equal(dirRes.ok, true);
    assert.deepEqual(dirRes.result, {
      status: 'unique',
      candidates: [path.join(workdir, 'packages')],
      kind: 'directory',
    });

    const suffix = await invoke('fs:resolve-path', [{ href: 'src/UniqueTarget.ts', workingDir: workdir }]);
    assert.equal(suffix.ok, true);
    assert.deepEqual(suffix.result, {
      status: 'unique',
      candidates: [nestedFile],
      kind: 'file',
    });

    const systemPath =
      process.platform === 'win32'
        ? path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
        : '/etc/hosts';
    const blocked = await invoke('fs:resolve-path', [{ href: systemPath, workingDir: workdir }]);
    assert.equal(blocked.ok, true);
    assert.deepEqual(blocked.result, { status: 'none', candidates: [] });

    const malformed = await invoke('fs:resolve-path', [null]);
    assert.equal(malformed.ok, true);
    assert.deepEqual(malformed.result, { status: 'none', candidates: [] });
  });

  // 3. maker:scan-at-resources
  await t.test('maker:scan-at-resources merges Claude project agents, enforces engine boundary, and handles errors', async () => {
    const claudeRes = await invoke('maker:scan-at-resources', ['claude-code', { workingDir: workdir }]);
    assert.equal(claudeRes.ok, true, JSON.stringify(claudeRes));
    assert.equal(claudeRes.result.success, true);
    assert.ok(claudeRes.result.items.some((item) => item.type === 'agent' && item.name === 'reviewer'));
    assert.ok(claudeRes.result.items.some((item) => item.type === 'file' && item.relPath === 'hello.txt'));

    const codexRes = await invoke('maker:scan-at-resources', ['codex', { workingDir: workdir }]);
    assert.equal(codexRes.ok, true);
    assert.equal(codexRes.result.success, true);
    assert.equal(
      codexRes.result.items.some((item) => item.type === 'agent' || item.relPath.startsWith('.claude/agents/')),
      false,
    );

    const badKind = await invoke('maker:scan-at-resources', ['invalid-engine', { workingDir: workdir }]);
    assert.equal(badKind.ok, true);
    assert.equal(badKind.result.success, false);
    assert.match(badKind.result.error, /INVALID_PARAMS/);

    const savedMaker = activeMaker;
    activeMaker = null;
    try {
      const noMaker = await invoke('maker:scan-at-resources', ['claude-code', { workingDir: workdir }]);
      assert.equal(noMaker.ok, true);
      assert.equal(noMaker.result.success, false);
      assert.match(noMaker.result.error, /unavailable/i);
    } finally {
      activeMaker = savedMaker;
    }
  });

  // 4. file-browser:remote-op
  await t.test('file-browser:remote-op supports CRUD, gzip/oversize, security checks, and graceful fs-watch no-op', async () => {
    const caps = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'caps', workdir }]);
    assert.equal(caps.ok, true, JSON.stringify(caps));
    assert.deepEqual(caps.result, {
      ok: true,
      gzip: true,
      showIgnoredDirs: true,
      completeDirectoryListing: true,
      fileRead: false,
      dirExport: false,
      folderAttachment: false,
    });

    // Desktop-only media/export ops fail closed with REMOTE_UNSUPPORTED.
    for (const op of ['fileUrl', 'exportFileStart', 'exportFileStatus', 'exportDirStart', 'exportDirStatus']) {
      const unsupported = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op, workdir, relPath: 'hello.txt' }]);
      assert.equal(unsupported.ok, true);
      assert.deepEqual(unsupported.result, { ok: false, message: 'REMOTE_UNSUPPORTED' });
    }

    // CRUD happy paths
    const listed = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'listDir', workdir, relPath: '' }]);
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.ok(listed.result.some((entry) => entry.name === 'hello.txt' && entry.type === 'file'));

    const created = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'createFile', workdir, relPath: 'notes.md' }]);
    assert.equal(created.ok, true);
    assert.equal(created.result.ok, true);

    const written = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'writeFile', workdir, relPath: 'notes.md', content: 'plain content' },
    ]);
    assert.equal(written.ok, true);
    assert.equal(written.result.ok, true);

    const readPlain = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'readFile', workdir, relPath: 'notes.md' }]);
    assert.equal(readPlain.ok, true);
    assert.equal(readPlain.result.ok, true);
    assert.equal(readPlain.result.data.content, 'plain content');

    // contentGz write + corrupt contentGz rejection
    const gzText = 'compressed-line\n'.repeat(500);
    const writtenGz = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'writeFile', workdir, relPath: 'notes.md', contentGz: gzipSync(Buffer.from(gzText, 'utf8')).toString('base64') },
    ]);
    assert.equal(writtenGz.ok, true);
    assert.equal(writtenGz.result.ok, true);
    assert.equal(fs.readFileSync(path.join(workdir, 'notes.md'), 'utf8'), gzText);

    const badGz = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'writeFile', workdir, relPath: 'notes.md', contentGz: 'not-valid-gzip!!!' },
    ]);
    assert.equal(badGz.ok, true);
    assert.deepEqual(badGz.result, { ok: false, message: 'invalid contentGz' });
    assert.equal(fs.readFileSync(path.join(workdir, 'notes.md'), 'utf8'), gzText);

    // Oversize (> 1.8 MiB JSON) without acceptGzip -> OVERSIZE; with acceptGzip -> gzip+base64.
    const bigText = 'A'.repeat(1_850_000);
    fs.writeFileSync(path.join(workdir, 'big-compressible.txt'), bigText);
    const noGz = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'readFile', workdir, relPath: 'big-compressible.txt' },
    ]);
    assert.equal(noGz.ok, true);
    assert.equal(noGz.result.ok, false);
    assert.equal(noGz.result.code, 'OVERSIZE');
    assert.equal(noGz.result.stat.size, bigText.length);

    const withGz = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'readFile', workdir, relPath: 'big-compressible.txt', acceptGzip: true },
    ]);
    assert.equal(withGz.ok, true);
    assert.equal(withGz.result.ok, true);
    assert.equal(withGz.result.data.contentEncoding, 'gzip');
    assert.equal(gunzipSync(Buffer.from(withGz.result.data.content, 'base64')).toString('utf8'), bigText);
    fs.rmSync(path.join(workdir, 'big-compressible.txt'), { force: true });

    // createFolder, renameEntry, stat, deleteEntry
    const folder = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'createFolder', workdir, relPath: 'sub' }]);
    assert.equal(folder.ok, true);
    assert.equal(folder.result.ok, true);

    const renamed = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'renameEntry', workdir, fromRel: 'notes.md', toRel: 'sub/notes-renamed.md' },
    ]);
    assert.equal(renamed.ok, true);
    assert.equal(renamed.result.ok, true);

    const st = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'stat', workdir, relPath: 'sub/notes-renamed.md' },
    ]);
    assert.equal(st.ok, true);
    assert.equal(st.result.type, 'file');

    const deleted = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'deleteEntry', workdir, relPath: 'sub' },
    ]);
    assert.equal(deleted.ok, true);
    assert.deepEqual(deleted.result, { ok: true });
    assert.equal(fs.existsSync(path.join(workdir, 'sub')), false);

    // Security: invalid/missing/file workdir rejected with exact IPC error codes.
    const invalidWd = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'listDir', workdir: '   ' }]);
    assert.equal(invalidWd.ok, false);
    assert.match(invalidWd.error.message, /\[REMOTE_WORKDIR_INVALID\]/);

    const missingWd = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'listDir', workdir: path.join(sandbox, 'does-not-exist') },
    ]);
    assert.equal(missingWd.ok, false);
    assert.match(missingWd.error.message, /\[REMOTE_WORKDIR_NOT_FOUND\]/);

    const fileWd = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [{ op: 'listDir', workdir: previewFile }]);
    assert.equal(fileWd.ok, false);
    assert.match(fileWd.error.message, /\[REMOTE_WORKDIR_NOT_DIRECTORY\]/);

    // Security: path traversal cannot read or mutate files outside workdir.
    const escapeRead = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'readFile', workdir, relPath: '../outside-secret.txt' },
    ]);
    assert.equal(escapeRead.ok, true);
    assert.equal(escapeRead.result.ok, false);
    assert.equal(escapeRead.result.code, 'READ_FAILED');

    const escapeWrite = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'writeFile', workdir, relPath: '../outside-secret.txt', content: 'pwned' },
    ]);
    assert.equal(escapeWrite.ok, true);
    assert.equal(escapeWrite.result.ok, false);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'do-not-read-outside');

    if (symlinkSupported) {
      const escapeLink = path.join(workdir, 'escape-link.txt');
      fs.symlinkSync(outsideFile, escapeLink);
      const symRead = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
        { op: 'readFile', workdir, relPath: 'escape-link.txt' },
      ]);
      assert.equal(symRead.ok, true);
      assert.equal(symRead.result.ok, false);
      fs.rmSync(escapeLink, { force: true });
    }

    // fs-watch subscribe / unsubscribe degrades gracefully as a silent no-op on Host v1.
    const sub = await invoke('device-link:subscribe', [{ topics: [`fs-watch:${workdir}`] }]);
    assert.equal(sub.ok, true, JSON.stringify(sub));
    const unsub = await invoke('device-link:unsubscribe', [{ topics: [`fs-watch:${workdir}`] }]);
    assert.equal(unsub.ok, true, JSON.stringify(unsub));
  });

  // 5. Coexistence plan A (profileHold): reads stay allowed, writes are refused.
  await t.test('profileHold keeps read-only channels/ops allowed and refuses all file-browser write ops', async () => {
    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile';
    try {
      // Read-only channels stay allowed while held.
      const preview = await invoke('text-file:read-preview', [{ filePath: previewFile }]);
      assert.equal(preview.ok, true);
      assert.equal(preview.result.success, true);

      const resolved = await invoke('fs:resolve-path', [{ href: 'hello.txt', workingDir: workdir }]);
      assert.equal(resolved.ok, true);
      assert.equal(resolved.result.status, 'unique');

      const scanned = await invoke('maker:scan-at-resources', ['claude-code', { workingDir: workdir }]);
      assert.equal(scanned.ok, true);
      assert.equal(scanned.result.success, true);

      // Read-only file-browser ops stay allowed while held.
      for (const readArgs of [
        { op: 'caps', workdir },
        { op: 'listDir', workdir, relPath: '' },
        { op: 'stat', workdir, relPath: 'hello.txt' },
        { op: 'readFile', workdir, relPath: 'hello.txt' },
      ]) {
        const res = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [readArgs]);
        assert.equal(res.ok, true, `read op ${readArgs.op} should succeed while held: ${JSON.stringify(res)}`);
      }

      // All write ops in file-browser:remote-op must be refused while held without touching disk.
      const beforeContent = fs.readFileSync(previewFile, 'utf8');
      for (const writeArgs of [
        { op: 'writeFile', workdir, relPath: 'hello.txt', content: 'mutated-while-held' },
        { op: 'createFile', workdir, relPath: 'created-while-held.txt' },
        { op: 'createFolder', workdir, relPath: 'folder-while-held' },
        { op: 'renameEntry', workdir, fromRel: 'hello.txt', toRel: 'renamed-while-held.txt' },
        { op: 'deleteEntry', workdir, relPath: 'hello.txt' },
      ]) {
        const res = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [writeArgs]);
        assert.equal(res.ok, false, `write op ${writeArgs.op} must fail while held: ${JSON.stringify(res)}`);
        assert.match(JSON.stringify(res.error), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
      }
      assert.equal(fs.readFileSync(previewFile, 'utf8'), beforeContent);
      assert.equal(fs.existsSync(path.join(workdir, 'created-while-held.txt')), false);
      assert.equal(fs.existsSync(path.join(workdir, 'folder-while-held')), false);
    } finally {
      held = null;
    }

    // Once released, write ops succeed again.
    const createdAfterRelease = await invoke(FILE_BROWSER_REMOTE_OP_CHANNEL, [
      { op: 'createFile', workdir, relPath: 'after-release.txt' },
    ]);
    assert.equal(createdAfterRelease.ok, true);
    assert.equal(createdAfterRelease.result.ok, true);
    assert.equal(fs.existsSync(path.join(workdir, 'after-release.txt')), true);
  });
});
