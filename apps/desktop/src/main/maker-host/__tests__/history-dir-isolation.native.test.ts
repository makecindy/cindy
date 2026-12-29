import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { CodexAgent } from '@cindy/maker-core/agents/codex';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type AgentDeps, type Logger, type NativeSubscriptionAccount } from '@cindy/maker-core';
import { createCodexLocalSessions } from '../codexLocalSessionsCore.js';

const binaryPath = process.env.CINDY_CODEX_TEST_BINARY;
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  })));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function syntheticAccessToken(account: string): string {
  const payload = Buffer.from(JSON.stringify({
    email: `${account}@example.invalid`,
    exp: 4102444800,
    'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'pro' },
  })).toString('base64url');
  return `test.${payload}.not-a-signature`;
}

describe.skipIf(!binaryPath)('CodexAgent external subscription historyDir isolation (native)', () => {
  it('writes new conversations and forks of unindexed external history only to private homes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-history-iso-'));
    roots.push(root);
    const externalHome = path.join(root, '.codex-work');
    const cindyHome = path.join(root, 'cindy-codex-home');
    const workDir = path.join(root, 'workspace');
    await fs.mkdir(externalHome, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    const token = syntheticAccessToken('external-acct');
    const authPath = path.join(externalHome, 'auth.json');
    const authBody = JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: token, access_token: token, refresh_token: 'synthetic-refresh', account_id: 'external-acct' },
      last_refresh: new Date().toISOString(),
    });
    await fs.writeFile(authPath, authBody, { mode: 0o600 });
    const authStatBefore = await fs.stat(authPath);

    const wireAuthHeaders: string[] = [];
    const server = createServer((req, res) => {
      const authHeader = String(req.headers.authorization ?? '');
      if (authHeader) wireAuthHeaders.push(authHeader);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end([
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_iso_1' } })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            item: {
              id: 'msg_iso_1',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'ISOLATION_OK' }],
            },
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_iso_1',
              usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
            },
          })}\n\n`,
        ].join(''));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback address');

    const indexed = new Map<string, { historyHome: string; sqliteHome: string; rolloutPath?: string }>();
    const profile: NativeSubscriptionAccount = {
      id: 'owner:openai:default',
      configDir: externalHome,
      historyDir: cindyHome,
      defaultProfile: true,
      assertCurrent() {},
      readState: async () => ({ authenticated: true, authSource: 'oauth', identity: 'external-acct@example.invalid' }),
      readCodexTokens: async () => ({ accessToken: token, chatgptAccountId: 'external-acct' }),
    };

    const storage = createCodexLocalSessions({ getUserDataDir: () => root });
    const prepareExternal = storage.prepareExternalCodexSessionForResume;
    const deps: AgentDeps = {
      logger,
      binaryPath: binaryPath!,
      auth: {
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
        triggerLogin: async () => ({ authenticated: true, authSource: 'oauth' }),
        logout: async () => {},
        getAuthEnv: async (opts) => ({
          HOME: root,
          USERPROFILE: root,
          CODEX_HOME: opts?.nativeSubscriptionAccount?.configDir ?? cindyHome,
          OPENAI_API_KEY: '',
          CODEX_API_KEY: '',
          NO_PROXY: '127.0.0.1,localhost',
        }),
      },
      runtimeConfig: {},
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: [
          '-c', 'model_provider="cindy_openai"',
          '-c', `model_providers.cindy_openai={name="OpenAI",base_url="http://127.0.0.1:${address.port}/v1",wire_api="responses",requires_openai_auth=true,request_max_retries=0,supports_websockets=false}`,
        ],
        extraEnv: {},
        codexProxyActive: true,
        codexDefaultModelProviderId: 'cindy_openai',
        codexRemoteCompactionProviderId: 'cindy_openai',
      }),
      prepareCodexResumeSession: async (threadId, context) => context?.sourceCodexHome
        ? prepareExternal(threadId, { codexHome: context.codexHome, sourceCodexHome: context.sourceCodexHome })
        : undefined,
      createCodexAuthTokenReader: () => async () => ({ accessToken: token, chatgptAccountId: 'external-acct' }),
      resolveCodexThreadStorage: async (threadId) => indexed.get(threadId),
      recordCodexThreadLocation: async (threadId, home, rolloutPath) => {
        indexed.set(threadId, { historyHome: home, sqliteHome: home, rolloutPath });
      },
    };

    const agent = new CodexAgent(deps);
    try {
      const handle = await agent.startSession({
        sessionId: 'native-history-iso-1',
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: profile,
      });

      const done = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'error') {
            const msg = typeof (event.data as { message?: unknown } | undefined)?.message === 'string'
              ? (event.data as { message: string }).message
              : 'Codex turn failed';
            throw new Error(msg);
          }
          if (event.type === 'done') return;
        }
        throw new Error('Codex stream ended before done');
      })();
      await handle.send({ type: 'user', content: 'Say ISOLATION_OK' });
      await done;

      const recorded = indexed.get(handle.id);
      const realCindyHome = await fs.realpath(cindyHome);
      expect(recorded?.historyHome).toBe(cindyHome);
      expect(recorded?.sqliteHome).toBe(cindyHome);
      expect(recorded?.rolloutPath && (await fs.realpath(recorded.rolloutPath)).startsWith(realCindyHome + path.sep)).toBe(true);
      await handle.close();

      expect(wireAuthHeaders).toContain(`Bearer ${token}`);
      expect(await fs.readdir(externalHome)).toEqual(['auth.json']);
      expect(await fs.readFile(authPath, 'utf8')).toBe(authBody);
      expect((await fs.stat(authPath)).mtimeMs).toBe(authStatBefore.mtimeMs);

      const cindyEntries = await fs.readdir(cindyHome);
      expect(cindyEntries).toContain('sessions');
      expect(cindyEntries.some((entry) => /^state_.*\.sqlite/.test(entry))).toBe(true);

      const sourceRollout = recorded!.rolloutPath!;
      const externalRollout = path.join(externalHome, path.relative(await fs.realpath(cindyHome), await fs.realpath(sourceRollout)));
      await fs.mkdir(path.dirname(externalRollout), { recursive: true });
      await fs.copyFile(sourceRollout, externalRollout);
      const beforeFork = await fs.readFile(externalRollout, 'utf8');
      indexed.delete(handle.id);
      const forkHome = path.join(root, 'linked-private-home');
      const forked = await agent.forkSdkSession({
        sourceSdkSessionId: handle.id,
        forkAtTimestampMs: Date.now() + 5_000,
        upToMessageId: undefined,
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...profile, historyDir: forkHome },
      });
      const child = indexed.get(forked.newSdkSessionId);
      expect(child?.sqliteHome).toBe(forkHome);
      expect(child?.rolloutPath && (await fs.realpath(child.rolloutPath)).startsWith(await fs.realpath(forkHome) + path.sep)).toBe(true);
      expect(forked.usedNativeForkAnchor).toBe(true);
      expect(await fs.readFile(child!.rolloutPath!, 'utf8')).toContain(handle.id);

      const customArchivedId = '0199ae4e-d6b0-7755-a755-66754cd7a977';
      const externalArchivedRollout = path.join(
        externalHome, 'archived_sessions', `rollout-2026-12-12T00-00-00-${customArchivedId}.jsonl`,
      );
      const customRolloutBody = beforeFork
        .replaceAll(handle.id, customArchivedId)
        .replace(/"model_provider":"[^"]+"/, '"model_provider":"unconfigured_external_provider"')
        .replace(/"active_permission_profile":\{"id":"[^"]+"\}/g, '"active_permission_profile":{"id":"external-custom-profile"}');
      await fs.mkdir(path.dirname(externalArchivedRollout), { recursive: true });
      await fs.writeFile(externalArchivedRollout, customRolloutBody);
      const customForkHome = path.join(root, 'custom-archived-fork-home');
      const customForked = await agent.forkSdkSession({
        sourceSdkSessionId: customArchivedId,
        forkAtTimestampMs: Date.now() + 5_000,
        upToMessageId: undefined,
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...profile, historyDir: customForkHome },
      });
      const customChild = indexed.get(customForked.newSdkSessionId);
      expect(customChild?.sqliteHome).toBe(customForkHome);
      expect(customChild?.rolloutPath && (await fs.realpath(customChild.rolloutPath)).startsWith(await fs.realpath(customForkHome) + path.sep)).toBe(true);
      expect(customForked.usedNativeForkAnchor).toBe(true);
      expect(await fs.readFile(externalArchivedRollout, 'utf8')).toBe(customRolloutBody);

      const resumeHome = path.join(root, 'resume-private-home');
      const resumed = await agent.startSession({
        sessionId: 'native-history-iso-resume',
        resumeSessionId: handle.id,
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...profile, historyDir: resumeHome },
      });
      expect(resumed.id).toBe(handle.id);
      expect(indexed.get(resumed.id)?.sqliteHome).toBe(resumeHome);
      await resumed.close();

      const indexedArchived = indexed.get(handle.id)!;
      expect(indexedArchived.rolloutPath).toBeTruthy();
      await agent.syncThreadArchiveState({
        threadId: handle.id,
        archived: true,
        assertCurrent() {},
      });
      const archivedEntry = indexed.get(handle.id)!;
      expect(archivedEntry.rolloutPath?.split(path.sep)).toContain('archived_sessions');

      const forkedFromArchived = await agent.forkSdkSession({
        sourceSdkSessionId: handle.id,
        forkAtTimestampMs: Date.now() + 5_000,
        upToMessageId: undefined,
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...profile, historyDir: resumeHome },
        shouldRestoreArchivedSource: () => true,
      });
      expect(forkedFromArchived.usedNativeForkAnchor).toBe(true);
      const archivedForkChild = indexed.get(forkedFromArchived.newSdkSessionId);
      expect(archivedForkChild?.rolloutPath?.split(path.sep)).toContain('sessions');
      expect(indexed.get(handle.id)?.rolloutPath?.split(path.sep)).toContain('archived_sessions');
      await expect(fs.stat(indexed.get(handle.id)!.rolloutPath!)).resolves.toBeTruthy();
      const resumedChild = await agent.startSession({
        sessionId: 'native-history-iso-archived-fork-child',
        resumeSessionId: forkedFromArchived.newSdkSessionId,
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: workDir,
        [NATIVE_SUBSCRIPTION_ACCOUNT]: { ...profile, historyDir: resumeHome },
      });
      expect(resumedChild.id).toBe(forkedFromArchived.newSdkSessionId);
      await resumedChild.close();

      expect((await fs.readdir(externalHome)).sort()).toEqual(['archived_sessions', 'auth.json', 'sessions']);
      expect(await fs.readdir(path.dirname(externalRollout))).toEqual([path.basename(externalRollout)]);
      expect(await fs.readFile(externalRollout, 'utf8')).toBe(beforeFork);
      expect((await fs.stat(authPath)).mtimeMs).toBe(authStatBefore.mtimeMs);
    } finally {
      await agent.dispose();
    }
  }, 45_000);
});
