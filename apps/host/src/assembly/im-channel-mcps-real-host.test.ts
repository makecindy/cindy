import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readHostEndpoint, requestHostStop } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import type { runFeishuProbe } from '../test-support/real-host-feishu-mcp-probe.js';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import {
  LOCAL_OWNER,
  buildIsolatedHostEnv,
  connectRealHostClient,
  dedicatedHostProfile,
  hostDir,
  maintenanceLoader,
  prepareLocalProfileSession,
  waitForRuntimeState,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const probeLoader = fileURLToPath(
  new URL('../test-support/real-host-im-mcp-probe-loader.ts', import.meta.url),
);

test('real apps/host/src/main.ts serve mounts the WeChat, Discord, Telegram, Feishu and group history tools and runs them against fake channels', { timeout: 240_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-im-mcps-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const env = buildIsolatedHostEnv(profileDir, {
    CINDY_HOST_WINDOW_IPC: '1',
    CINDY_TEST_IM_MCP_PROBE: '1',
  });

  const child = spawn(
    process.execPath,
    [
      '--import', 'tsx',
      '--import', './src/loaders/register-raw.mjs',
      '--import', esmImportSpecifier(maintenanceLoader),
      '--import', esmImportSpecifier(probeLoader),
      'src/main.ts',
      'serve',
    ],
    { cwd: hostDir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  let logs = '';
  child.stdout?.on('data', (chunk) => { logs = (logs + chunk.toString('utf8')).slice(-8000); });
  child.stderr?.on('data', (chunk) => { logs = (logs + chunk.toString('utf8')).slice(-8000); });
  let resolveProbePort: ((port: number) => void) | null = null;
  let rejectProbePort: ((err: Error) => void) | null = null;
  const probePortPromise = new Promise<number>((resolve, reject) => {
    resolveProbePort = resolve;
    rejectProbePort = reject;
  });
  probePortPromise.catch(() => undefined);
  child.on('message', (packet: unknown) => {
    if (!packet || typeof packet !== 'object') return;
    const msg = packet as { type?: string; instanceId?: string; port?: number };
    if (msg.type === 'cindy-window-ready-v1' && typeof msg.instanceId === 'string') {
      child.send?.({
        type: 'cindy-window-key-v1',
        instanceId: msg.instanceId,
        spki,
      });
    } else if (msg.type === 'cindy-im-mcp-probe-ready' && typeof msg.port === 'number') {
      resolveProbePort?.(msg.port);
    }
  });
  child.once('exit', (code, signal) => {
    rejectProbePort?.(new Error(`Host exited before probe ready (code=${code} signal=${signal}): ${logs}`));
  });
  const exited = once(child, 'exit');
  exited.catch(() => undefined);
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      await requestHostStop(profileDir);
    } catch {
      child.kill('SIGTERM');
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bound graceful real-Host shutdown before escalating to SIGKILL in cleanup
          graceTimer = setTimeout(resolve, 10_000);
          graceTimer.unref();
        }),
      ]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bound post-SIGKILL exit wait so test teardown never hangs
          killTimer = setTimeout(resolve, 2_000);
          killTimer.unref();
        }),
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
  });

  await new Promise<void>((resolve, reject) => {
    const checkListening = () => {
      if (logs.includes('cindy-host listening on ')) {
        child.stdout?.off('data', checkListening);
        resolve();
      }
    };
    child.stdout?.on('data', checkListening);
    child.once('exit', (code, signal) => {
      reject(new Error(`Host exited early (code=${code} signal=${signal}): ${logs}`));
    });
    checkListening();
  });
  const endpoint = readHostEndpoint(profileDir);
  assert.ok(endpoint?.instanceId && endpoint.baseUrl, `Host endpoint missing: ${logs}`);

  const ready = await waitForRuntimeState(profileDir, endpoint.instanceId, ['ready']);
  assert.equal(ready.runtime?.state, 'ready', JSON.stringify(ready));
  assert.equal(ready.runtime?.owner, LOCAL_OWNER);

  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: endpoint.baseUrl,
    instanceId: endpoint.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 },
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });

  for (const serverName of ['cindy_wechat', 'cindy_discord', 'cindy_telegram_bot', 'cindy_feishu_bot', 'cindy_group_history']) {
    const res = await client.invoke('maker:mcp:custom:update', [{
      id: serverName,
      name: serverName,
      transport: 'http',
      url: 'https://fixture.invalid/mcp',
      headers: {},
    }]);
    assert.equal(res.body.ok, false, `${serverName}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error?.code, 'INVALID_PARAMS', `${serverName}: ${JSON.stringify(res.body)}`);
    assert.match(
      String(res.body.error?.message ?? ''),
      /reserved by a builtin or engine MCP server/,
      `${serverName}: ${JSON.stringify(res.body)}`,
    );
  }

  const pluginsList = await client.invoke<Array<{ id: string; available?: boolean }>>(
    'maker:plugins:list',
    [null, true, { botId: 'audit-bot', agentKind: 'claude-code' }],
  );
  assert.equal(pluginsList.status, 200, JSON.stringify(pluginsList.body));
  assert.equal(pluginsList.body.ok, true, JSON.stringify(pluginsList.body));
  const wechatEntry = pluginsList.body.result?.find((entry) => entry.id === 'wechat');
  assert.ok(wechatEntry, JSON.stringify(pluginsList.body.result));
  assert.equal(wechatEntry.available, true, JSON.stringify(wechatEntry));

  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let port: number;
  try {
    port = await Promise.race([
      probePortPromise,
      new Promise<never>((_, reject) => {
        // real-wait: bound probe IPC readiness wait after real Host is already listening
        probeTimer = setTimeout(() => {
          reject(new Error(`Timed out waiting for IM MCP probe port: ${logs}`));
        }, 15_000);
        probeTimer.unref();
      }),
    ]);
  } finally {
    if (probeTimer) clearTimeout(probeTimer);
  }
  const probeRes = await fetch(`http://127.0.0.1:${port}/run`, { method: 'POST' });
  const probe = (await probeRes.json()) as {
    ok: boolean;
    providerNames: string[];
    wechat: { tools: string[]; sendOk: { isError: boolean }; guestDenied: { isError: boolean }; sent: Array<{ peerId: string; text: string }> };
    discord: { tools: string[]; listInnerOk: boolean; sendOk: { isError: boolean }; editDenied: { isError: boolean; body: { errorCode?: string } }; postsCount: number };
    feishu: Awaited<ReturnType<typeof runFeishuProbe>>;
    telegram: { enabledForTelegram: boolean; enabledForDesktop: boolean; tools: string[]; chatOk: { isError: boolean }; sendOk: { isError: boolean }; pinDenied: { isError: boolean; body: { errorCode?: string } }; calls: Array<{ method: string }> };
  };
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.ok(probe.providerNames.includes('cindy_wechat'));
  assert.ok(probe.providerNames.includes('cindy_discord'));
  assert.ok(probe.providerNames.includes('cindy_telegram_bot'));

  assert.deepEqual(probe.wechat.tools, ['call_tool', 'list_tools']);
  assert.equal(probe.wechat.sendOk.isError, false, JSON.stringify(probe.wechat.sendOk));
  assert.equal(probe.wechat.guestDenied.isError, true, JSON.stringify(probe.wechat.guestDenied));
  assert.deepEqual(probe.wechat.sent, [{ peerId: 'wx-owner-peer', text: 'real-host-wx-ok' }]);

  assert.deepEqual(probe.discord.tools, ['call_tool', 'list_tools', 'status']);
  assert.equal(probe.discord.listInnerOk, true, JSON.stringify(probe.discord));
  assert.equal(probe.discord.sendOk.isError, false, JSON.stringify(probe.discord.sendOk));
  assert.equal(probe.discord.editDenied.isError, true);
  assert.equal(probe.discord.editDenied.body.errorCode, 'DISCORD_OWNER_REQUIRED');
  assert.equal(probe.discord.postsCount, 1);

  assert.equal(probe.telegram.enabledForTelegram, true);
  assert.equal(probe.telegram.enabledForDesktop, false);
  assert.deepEqual(probe.telegram.tools, [
    'call_api', 'delete_message', 'download_file', 'get_chat',
    'pin_message', 'send_media', 'send_poll', 'send_text', 'set_reaction',
  ]);
  assert.equal(probe.telegram.chatOk.isError, false, JSON.stringify(probe.telegram.chatOk));
  assert.equal(probe.telegram.sendOk.isError, false, JSON.stringify(probe.telegram.sendOk));
  assert.equal(probe.telegram.pinDenied.isError, true);
  assert.equal(probe.telegram.pinDenied.body.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(probe.telegram.calls.map((c) => c.method), ['getChat', 'sendMessage']);

  const { feishu } = probe;
  assert.ok(feishu.mounted, JSON.stringify(feishu));
  assert.equal(feishu.verdict, 'connected');
  assert.deepEqual([feishu.enabledBefore, feishu.enabledAfter], [true, true]);
  for (const name of ['call_api', 'get_chat', 'get_message', 'interactive_card', 'send_file', 'send_markdown', 'send_text', 'set_reaction']) {
    assert.ok(feishu.toolNames.includes(name), name);
  }
  for (const call of [feishu.reply, feishu.file, feishu.reaction, feishu.api, feishu.notice, feishu.found]) {
    assert.equal(call.isError, false, call.raw);
  }
  assert.deepEqual(feishu.beforeLane, []);
  assert.deepEqual(feishu.lane.map(({ method, path: route }) => `${method} ${route}`), [
    'POST /open-apis/im/v1/messages/om_trigger/reply',
    'POST /open-apis/im/v1/files',
    'POST /open-apis/im/v1/messages',
    'POST /open-apis/im/v1/messages/om_trigger/reactions',
    'GET /open-apis/im/v1/chats/oc_group',
  ]);
  assert.match(feishu.lane[0].body, /real-host-feishu-reply/);
  assert.match(feishu.lane[1].body, /fixture report/);
  assert.equal(feishu.fileDenied.body.errorCode, 'PERMISSION_DENIED');
  assert.equal(feishu.afterTurn.body.errorCode, 'NO_ACTIVE_FEISHU_SCOPE');
  assert.deepEqual(feishu.noticeRequests.map(({ path: route }) => route), ['/open-apis/im/v1/messages']);
  assert.match(feishu.noticeRequests[0].body, /ou_owner[\s\S]*real-host-feishu-notice|real-host-feishu-notice[\s\S]*ou_owner/);
  assert.deepEqual(feishu.linked, [{ sessionId: 'real-host-im-probe-session' }]);
  assert.equal(feishu.noAccess.body.errorCode, 'NO_ACTIVE_IM_SCOPE');
  assert.match(feishu.found.raw, /in this group/);
  assert.doesNotMatch(feishu.found.raw, /another group/);
  assert.match(feishu.otherGroup.raw, /PERMISSION_DENIED/);
  assert.equal(feishu.image.body.imageCount, 1, feishu.image.raw);

  await client.close();
  await requestHostStop(profileDir);
  const [exitCode] = await exited;
  assert.equal(exitCode, 0, logs);
});
