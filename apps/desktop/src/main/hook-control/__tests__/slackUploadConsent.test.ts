import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLiziMcpProviders, type SlackToolBridgeLike } from '@cindy/mcps';
import { slackShareJournal } from '../slackShareReceipt.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GhostSetupInteractionBridge } from '../../cindy-brain/ghostSetupInteractionBridge.js';
import { openRetryableAuthorizationCard } from '../../plugin-oauth/deviceCard.js';
import { assistPluginOauth } from '../../plugin-oauth/controller.js';
import { OauthTransactions } from '../../plugin-oauth/transactions.js';
import { SlackUploadAuthorizer, type SlackUploadConsentEvent } from '../slackUploadConsent.js';
import type { SlackHookView } from '../../../shared/hookControlIpc.js';
import type { BindUpdatePayload } from '@cindy/slack-hook-protocol';

describe('Slack upload authorization in the task', () => {
  it.each([
    'confirmed',
    'replayed_pending',
    'early',
    'denied',
    'cancelled',
    'other_user',
    'scope_missing',
    'bad_url',
  ] as const)('%s', async (scenario) => {
    const authorizer = new SlackUploadAuthorizer();
    const frames: unknown[] = [];
    const cards = new GhostSetupInteractionBridge({ broadcast: (_channel, frame) => frames.push(frame) });
    const view = {
      pendingBind: null,
      bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
    } as unknown as SlackHookView;
    const address =
      (scenario === 'bad_url' ? 'https://example.org' : 'https://slack.com') +
      '/oauth/v2/authorize?state=private-value&team=T1&user_scope=files:write';
    const update = (state: BindUpdatePayload['state'], user: string | null = null) => {
      authorizer.onUpdate({
        state,
        teamId: 'T1',
        purpose: 'communications',
        slackUserId: user,
        slackUserName: null,
        message: null,
        ...(state === 'pending' && { authorizeUrl: address }),
      });
    };
    const manager = {
      snapshot: () => view,
      cancelPendingBind: vi.fn(() => true),
      renewPendingBind: (value: string) => view.pendingBind?.authorizeUrl === value,
      callSlackTool: vi.fn(async (tool: string) => {
        if (tool === 'status')
          return {
            ok: true as const,
            result: {
              teamId: 'T1',
              slackUserId: 'U1',
              communicationsEnabled: true,
              scopes: scenario === 'scope_missing' ? [] : ['files:write'],
            },
          };
        view.pendingBind = {
          state: 'pending',
          authorizeUrl: address,
          teamId: 'T1',
          purpose: 'communications',
          reason: null,
          installUrl: null,
          intent: 'add',
          message: null,
        };
        if (scenario !== 'replayed_pending') update('pending');
        return {
          ok: true as const,
          result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' },
        };
      }),
    };
    if (scenario === 'replayed_pending') {
      view.pendingBind = {
        state: 'pending',
        authorizeUrl: address,
        teamId: 'T1',
        purpose: 'communications',
        reason: null,
        installUrl: null,
        intent: 'add',
        message: null,
      };
    }
    const browser = vi.fn(async () => {});
    const done = authorizer.request(
      {
        sessionId: 'task',
        teamId: 'T1',
        slackUserId: 'U1',
        current: () => true,
        signal: new AbortController().signal,
      },
      manager,
      (input) =>
        openRetryableAuthorizationCard(input, {
          bridge: cards,
          openExternal: browser,
          copy: { title: 'Allow Slack uploads', description: 'Billing' },
        }),
    );
    if (scenario === 'bad_url') {
      expect(await done).toBe('unavailable');
      expect(browser).not.toHaveBeenCalled();
      expect(cards.pendingSnapshots()).toEqual([]);
      return;
    }
    await vi.waitFor(() => expect(cards.pendingSnapshots('task')).toHaveLength(1));
    const card = cards.pendingSnapshots('task')[0].request;
    expect(JSON.stringify(frames)).not.toContain('private-value');
    expect(browser).not.toHaveBeenCalled();
    const target = { id: 1, isDestroyed: () => false, send: vi.fn() };
    if (scenario === 'cancelled') {
      cards.resolve(
        card.requestId,
        { kind: 'plugin_setup', action: 'cancel', expectedRevision: card.revision },
        target,
      );
    } else {
      if (scenario !== 'early') {
        cards.resolve(
          card.requestId,
          {
            kind: 'plugin_setup',
            action: 'run_action',
            actionId: card.steps[0].action!.id,
            expectedRevision: card.revision,
          },
          target,
        );
        await vi.waitFor(() => expect(browser).toHaveBeenCalledExactlyOnceWith(address));
      }
      view.pendingBind = null;
      update(
        scenario === 'denied' ? scenario : 'confirmed',
        scenario === 'other_user' ? 'U2' : 'U1',
      );
      if (scenario === 'confirmed') update('confirmed', 'U1');
    }
    const expected = {
      confirmed: 'authorized',
      replayed_pending: 'authorized',
      early: 'account_changed',
      denied: 'denied',
      cancelled: 'cancelled',
      other_user: 'account_changed',
      scope_missing: 'account_changed',
    } as const;
    expect(await done).toBe(expected[scenario]);
    expect(cards.pendingSnapshots()).toEqual([]);
    expect(JSON.stringify(frames)).not.toContain('private-value');
  });
});

const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  vi.useRealTimers();
});

function consent() {
  const events: SlackUploadConsentEvent[] = [];
  const authorizer = new SlackUploadAuthorizer((event) => events.push(event));
  const cards = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const view = {
    pendingBind: null,
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  const link = (serial: number) =>
    `https://slack.com/oauth/v2/authorize?state=private-${serial}&team=T1&user_scope=files:write`;
  let issued = 0;
  const server = { refuse: false, granted: false, hold: undefined as Promise<void> | undefined };
  const update = (state: BindUpdatePayload['state'], extra: Partial<BindUpdatePayload> = {}) =>
    authorizer.onUpdate({
      state,
      teamId: 'T1',
      purpose: 'communications',
      slackUserId: null,
      slackUserName: null,
      message: null,
      ...extra,
    });
  const manager = {
    snapshot: () => view,
    cancelPendingBind: vi.fn(() => {
      view.pendingBind = null;
      return true;
    }),
    renewPendingBind: vi.fn((value: string) => view.pendingBind?.authorizeUrl === value),
    callSlackTool: vi.fn(async (tool: string) => {
      if (tool === 'status')
        return {
          ok: true as const,
          result: {
            teamId: 'T1',
            slackUserId: 'U1',
            communicationsEnabled: true,
            scopes: server.granted ? ['files:write'] : [],
          },
        };
      if (server.refuse) return { ok: false as const, error: { code: 'INTERNAL', message: 'down' } };
      if (server.granted) return { ok: true as const, result: { status: 'already_authorized' } };
      await server.hold;
      issued += 1;
      const authorizeUrl = link(issued);
      view.pendingBind = {
        state: 'pending',
        authorizeUrl,
        teamId: 'T1',
        purpose: 'communications',
        reason: null,
        installUrl: null,
        intent: 'add',
        message: null,
      };
      update('pending', { authorizeUrl });
      return {
        ok: true as const,
        result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' },
      };
    }),
  };
  const task = new AbortController();
  const browser = vi.fn(async (_url: string) => {});
  const done = authorizer.request(
    { sessionId: 'task', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: task.signal },
    manager,
    (input) =>
      openRetryableAuthorizationCard(input, {
        bridge: cards,
        openExternal: browser,
        copy: { title: 'Allow Slack uploads', description: 'Billing' },
      }),
  );
  const card = () => cards.pendingSnapshots('task')[0]?.request;
  const action = () => ({
    requestId: card().requestId,
    actionId: card().steps[0].action!.id,
    expectedRevision: card().revision,
  });
  const phones = new OauthTransactions({
    owner: () => 'member',
    available: () => true,
    bind: async () => ({ ghostId: 'cindy_slack', current: () => cards.pendingSnapshots().length === 1 }),
    run: (request) => cards.resolve(request.requestId, { kind: 'plugin_setup', action: 'run_action', ...request }),
  });
  releases.push(() => {
    task.abort();
    phones.cancelPeer();
  });
  return {
    authorizer,
    events,
    cards,
    manager,
    server,
    browser,
    phones,
    done,
    card,
    link,
    step: () => card().steps[0],
    click: () =>
      cards.resolve(
        card().requestId,
        { kind: 'plugin_setup', action: 'run_action', ...action() },
        { id: 1, isDestroyed: () => false, send: vi.fn() },
      ),
    phone: (openExternal: (url: string) => Promise<void>) =>
      assistPluginOauth(
        {
          invoke: (request) => phones.request('phone', request),
          assertCurrent: () => {},
          openExternal,
          pause: () => new Promise((resolve) => setTimeout(resolve, 1)),
        },
        action(),
      ),
    expire: () => {
      view.pendingBind = null;
      update('expired');
    },
    approve: () => {
      view.pendingBind = null;
      server.granted = true;
      update('confirmed', { slackUserId: 'U1' });
    },
  };
}

describe('Slack upload authorization survives a dead link or attempt', () => {
  it('opens a fresh link when the card is clicked after the first link expired', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    h.expire();
    expect(h.step()).toMatchObject({ phase: 'pending' });
    h.click();
    await vi.waitFor(() => expect(h.browser).toHaveBeenCalledExactlyOnceWith(h.link(2)));
    h.approve();
    expect(await h.done).toBe('authorized');
    expect(h.events).toEqual(['link_expired', 'link_requested', 'result_authorized']);
  });

  it('restarts the link window on a click and offers another try when it still runs out', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    h.click();
    await vi.waitFor(() => expect(h.browser).toHaveBeenCalledExactlyOnceWith(h.link(1)));
    expect(h.manager.renewPendingBind).toHaveBeenCalledExactlyOnceWith(h.link(1));
    expect(h.step().phase).toBe('waiting_external');
    h.expire();
    expect(h.step()).toMatchObject({ phase: 'failed', errorCode: 'TIMEOUT' });
    expect(h.card().terminal).toBeUndefined();
    h.click();
    await vi.waitFor(() => expect(h.browser).toHaveBeenLastCalledWith(h.link(2)));
    expect(h.step().errorCode).toBeUndefined();
    h.approve();
    expect(await h.done).toBe('authorized');
  });

  it.each(['browser', 'server'] as const)('keeps the card usable when the %s fails once', async (broken) => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    if (broken === 'browser') h.browser.mockRejectedValueOnce(new Error('no browser'));
    else {
      h.expire();
      h.server.refuse = true;
    }
    h.click();
    await vi.waitFor(() => expect(h.step()).toMatchObject({ phase: 'failed', errorCode: 'AUTH_FAILED' }));
    h.server.refuse = false;
    h.click();
    await vi.waitFor(() =>
      expect(h.browser).toHaveBeenLastCalledWith(h.link(broken === 'browser' ? 1 : 2)),
    );
    h.approve();
    expect(await h.done).toBe('authorized');
  });

  it('continues without another page when access was granted meanwhile', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    h.expire();
    h.server.granted = true;
    h.click();
    expect(await h.done).toBe('authorized');
    expect(h.browser).not.toHaveBeenCalled();
  });

  it.each(['before_approval', 'after_approval'] as const)(
    'finishes when the phone drops after opening the page, %s',
    async (order) => {
      const h = consent();
      await vi.waitFor(() => expect(h.card()).toBeDefined());
      let shown!: (url: string) => void;
      const page = new Promise<string>((resolve) => {
        shown = resolve;
      });
      const phone = h.phone(async (url) => {
        shown(url);
        await new Promise(() => {});
      });
      phone.catch(() => {});
      expect(await page).toBe(h.link(1));
      if (order === 'after_approval') {
        h.approve();
        expect(h.card().terminal).toBeUndefined();
      }
      h.phones.cancelPeer('phone');
      if (order === 'before_approval') {
        expect(h.step()).toMatchObject({ phase: 'failed', errorCode: 'AUTH_CANCELLED' });
        expect(h.manager.cancelPendingBind).not.toHaveBeenCalled();
        h.approve();
      }
      expect(await h.done).toBe('authorized');
    },
  );

  it('lets the desktop take over after the phone gives up', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    await expect(
      h.phone(async () => {
        throw new Error('declined');
      }),
    ).rejects.toThrow();
    expect(h.step()).toMatchObject({ phase: 'failed', errorCode: 'AUTH_CANCELLED' });
    h.click();
    await vi.waitFor(() => expect(h.browser).toHaveBeenCalledExactlyOnceWith(h.link(1)));
    h.approve();
    expect(await h.done).toBe('authorized');
  });

  it('reports success to a phone that finished in its browser', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    const phone = h.phone(async () => h.approve());
    expect(await h.done).toBe('authorized');
    await expect(phone).resolves.toEqual({ accepted: true });
  });

  it('ends as expired only after the user stays away, counted from the last click', async () => {
    vi.useFakeTimers();
    const h = consent();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    h.click();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(h.card().terminal).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await h.done).toBe('expired');
    expect(h.card()).toBeUndefined();
    expect(h.manager.cancelPendingBind).toHaveBeenCalledOnce();
    expect(h.events).toEqual(['cancelled_by_idle', 'result_expired']);
  });

  it('withdraws a replacement link that arrives after the authorization was cancelled', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    h.expire();
    let release!: () => void;
    h.server.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.click();
    await vi.waitFor(() => expect(h.events).toContain('link_requested'));
    h.authorizer.cancel();
    expect(await h.done).toBe('unavailable');
    expect(h.manager.cancelPendingBind).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(h.manager.cancelPendingBind).toHaveBeenCalledOnce());
    expect(h.manager.snapshot().pendingBind).toBeNull();
  });

  it('does not blame the user when the Slack connection drops', async () => {
    const h = consent();
    await vi.waitFor(() => expect(h.card()).toBeDefined());
    h.authorizer.cancel();
    expect(await h.done).toBe('unavailable');
    expect(h.events).toEqual(['cancelled_by_connection', 'result_unavailable']);
    expect(JSON.stringify(h.events)).not.toContain('private-');
  });
});

it('resumes the original file after a click and reuses the receipt when the gateway is recreated', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'slack-personal-upload-'));
  const gateway = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const authorization = new SlackUploadAuthorizer();
  const serviceView = {
    pendingBind: null,
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  const address = 'https://slack.com/oauth/v2/authorize?state=private-value&team=T1&user_scope=files:write';
  const bytes = Buffer.from([0, 255, 128, 13, 10, 65]);
  let granted = false;
  const calls: string[] = [];
  const files = path.join(root, 'files');
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
  const clients: Client[] = [];
  try {
    await mkdir(files);
    await writeFile(path.join(files, 'bill.pdf'), bytes);
    const call = async (tool: string, args?: Record<string, unknown>, team?: string) => {
      expect(team).toBe('T1');
      const ok = (result: unknown) => ({ ok: true as const, result });
      if (tool === 'status')
        return ok({
          teamId: 'T1',
          slackUserId: 'U1',
          communicationsEnabled: true,
          scopes: granted ? ['files:write'] : [],
        });
      if (tool === 'listTools')
        return ok({
          tools: granted
            ? [
                {
                  name: 'slack_get_file_upload_url',
                  inputSchema: {
                    type: 'object',
                    properties: { filename: { type: 'string' }, content_length: { type: 'integer' } },
                    required: ['filename', 'content_length'],
                  },
                },
                {
                  name: 'slack_complete_file_upload',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      file_id: { type: 'string' },
                      channel_id: { type: 'string' },
                      thread_ts: { type: 'string' },
                    },
                  },
                },
              ]
            : [{ name: 'cindy_request_file_upload_access' }],
        });
      calls.push(String(args?.name));
      if (args?.name === 'cindy_request_file_upload_access') {
        serviceView.pendingBind = {
          state: 'pending',
          purpose: 'communications',
          teamId: 'T1',
          authorizeUrl: address,
          message: null,
          reason: null,
          installUrl: null,
          intent: 'add',
        };
        authorization.onUpdate({
          state: 'pending',
          teamId: 'T1',
          purpose: 'communications',
          authorizeUrl: address,
          slackUserId: null,
          slackUserName: null,
          message: null,
        });
        return ok({ status: 'authorization_required', teamId: 'T1', scope: 'files:write' });
      }
      if (args?.name === 'slack_get_file_upload_url') {
        expect(args.arguments).toEqual({ filename: 'bill.pdf', content_length: bytes.length });
        return ok({
          structuredContent: { upload_url: 'https://files.slack.com/upload/private-value', file_id: 'F1' },
        });
      }
      expect(args?.arguments).toEqual({ file_id: 'F1', channel_id: 'D1', thread_ts: '123.456' });
      return ok({ structuredContent: { ok: true, files: [{ id: 'F1' }] } });
    };
    const mgr = {
      snapshot: () => serviceView,
      cancelPendingBind: () => true,
      renewPendingBind: (value: string) => serviceView.pendingBind?.authorizeUrl === value,
      callSlackTool: call,
    };
    const browser = vi.fn(async () => {});
    const bridge: SlackToolBridgeLike = {
      availability: () => ({ bound: true, connected: true, serverSupportsTools: true }),
      callTool: call,
      authorizeUpload: (input) =>
        authorization.request(input, mgr, (card) =>
          openRetryableAuthorizationCard(card, {
            bridge: gateway,
            openExternal: browser,
            copy: { title: 'Slack', description: input.filename! },
          }),
        ),
    };
    const connect = async () => {
      const provider = createLiziMcpProviders({
        slackHook: {
          getBridge: () => bridge,
          captureFileAction: () => ({
            key: 'live-turn',
            current: () => true,
            journal: slackShareJournal(path.join(root, 'receipts'), 's', 'user-input'),
          }),
        },
      }).find((p) => p.name === 'cindy_slack')!;
      const config = provider.toClaudeSdkConfig({
        agentKind: 'claude-code',
        workingDir: files,
        sessionId: 's',
      }) as { type: string; instance: McpServer };
      if (!config || config.type !== 'sdk') throw new Error('Slack gateway unavailable');
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '1' });
      await Promise.all([config.instance.connect(a), client.connect(b)]);
      clients.push(client);
      return client;
    };
    const send = (client: Client) =>
      client.callTool({
        name: 'slack_call_tool',
        arguments: {
          name: 'cindy_send_file',
          team_id: 'T1',
          args: { channel_id: 'D1', thread_ts: '123.456', file_path: 'bill.pdf' },
        },
      });
    const original = send(await connect());
    await vi.waitFor(() => expect(gateway.pendingSnapshots('s')).toHaveLength(1));
    const card = gateway.pendingSnapshots('s')[0].request;
    expect(browser).not.toHaveBeenCalled();
    gateway.resolve(
      card.requestId,
      {
        kind: 'plugin_setup',
        action: 'run_action',
        actionId: card.steps[0].action!.id,
        expectedRevision: card.revision,
      },
      { id: 1, isDestroyed: () => false, send: vi.fn() },
    );
    await vi.waitFor(() => expect(browser).toHaveBeenCalledExactlyOnceWith(address));
    serviceView.pendingBind = null;
    granted = true;
    authorization.onUpdate({
      state: 'confirmed',
      teamId: 'T1',
      purpose: 'communications',
      slackUserId: 'U1',
      slackUserName: null,
      message: null,
    });
    const receipt = await original;
    expect(JSON.stringify(receipt)).toContain('shared');
    expect(JSON.stringify(receipt)).not.toContain('private-value');
    expect(await send(await connect())).toEqual(receipt);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]?.body).toEqual(bytes);
    expect(calls).toEqual([
      'cindy_request_file_upload_access',
      'slack_get_file_upload_url',
      'slack_complete_file_upload',
    ]);
  } finally {
    fetcher.mockRestore();
    await Promise.all(clients.map((client) => client.close()));
    await rm(root, { recursive: true, force: true });
  }
});

it('cancelling during link refresh does not revoke a subsequent authorization request pending bind', async () => {
  const authorizer = new SlackUploadAuthorizer();
  const cards = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const firstUrl = 'https://slack.com/oauth/v2/authorize?state=first&team=T1&user_scope=files:write';
  const secondUrl = 'https://slack.com/oauth/v2/authorize?state=second&team=T1&user_scope=files:write';
  const view = {
    pendingBind: null as SlackHookView['pendingBind'],
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  let callCount = 0;
  let releaseRefresh!: (val: { ok: true; result: { status: string; teamId: string; scope: string } }) => void;
  const manager = {
    snapshot: () => view,
    cancelPendingBind: vi.fn(() => {
      view.pendingBind = null;
      return true;
    }),
    renewPendingBind: () => false,
    callSlackTool: vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        view.pendingBind = {
          state: 'pending',
          authorizeUrl: firstUrl,
          teamId: 'T1',
          purpose: 'communications',
          reason: null,
          installUrl: null,
          intent: 'add',
          message: null,
        };
        authorizer.onUpdate({
          state: 'pending',
          teamId: 'T1',
          purpose: 'communications',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: firstUrl,
        });
        return { ok: true as const, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } };
      }
      if (callCount === 2) {
        return await new Promise<{ ok: true; result: { status: string; teamId: string; scope: string } }>((resolve) => {
          releaseRefresh = resolve;
        });
      }
      view.pendingBind = {
        state: 'pending',
        authorizeUrl: secondUrl,
        teamId: 'T1',
        purpose: 'communications',
        reason: null,
        installUrl: null,
        intent: 'add',
        message: null,
      };
      authorizer.onUpdate({
        state: 'pending',
        teamId: 'T1',
        purpose: 'communications',
        slackUserId: null,
        slackUserName: null,
        message: null,
        authorizeUrl: secondUrl,
      });
      return { ok: true as const, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } };
    }),
  };
  const openCard = (input: Parameters<typeof openRetryableAuthorizationCard>[0]) =>
    openRetryableAuthorizationCard(input, {
      bridge: cards,
      openExternal: vi.fn(async () => {}),
      copy: { title: 'Allow Slack uploads', description: 'Billing' },
    });

  const firstAbort = new AbortController();
  const firstReq = authorizer.request(
    { sessionId: 'task-1', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: firstAbort.signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(cards.pendingSnapshots('task-1')).toHaveLength(1));

  view.pendingBind = null;
  authorizer.onUpdate({
    state: 'expired',
    teamId: 'T1',
    purpose: 'communications',
    slackUserId: null,
    slackUserName: null,
    message: null,
  });
  const card1 = cards.pendingSnapshots('task-1')[0].request;
  const target = { id: 1, isDestroyed: () => false, send: vi.fn() };
  cards.resolve(
    card1.requestId,
    { kind: 'plugin_setup', action: 'run_action', actionId: card1.steps[0].action!.id, expectedRevision: card1.revision },
    target,
  );
  await vi.waitFor(() => expect(callCount).toBe(2));

  firstAbort.abort();
  expect(await firstReq).toBe('cancelled');
  expect(manager.cancelPendingBind).not.toHaveBeenCalled();

  const secondAbort = new AbortController();
  const secondReq = authorizer.request(
    { sessionId: 'task-2', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: secondAbort.signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(cards.pendingSnapshots('task-2')).toHaveLength(1));
  expect(manager.snapshot().pendingBind?.authorizeUrl).toBe(secondUrl);

  releaseRefresh({ ok: true, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(manager.cancelPendingBind).not.toHaveBeenCalled();
  expect(manager.snapshot().pendingBind?.authorizeUrl).toBe(secondUrl);

  secondAbort.abort();
  expect(await secondReq).toBe('cancelled');
});

it('does not cancel a settings-initiated communications rebind when a cancelled refresh settles with an error', async () => {
  const cards = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const authorizer = new SlackUploadAuthorizer();
  const firstUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=first&user_scope=files%3Awrite';
  const settingsUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=settings&user_scope=files%3Awrite';
  let callCount = 0;
  let releaseRefresh!: (v: { ok: false; error: { code: string; message: string } }) => void;
  const view = {
    pendingBind: null as SlackHookView['pendingBind'],
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  const manager = {
    snapshot: () => view,
    cancelPendingBind: vi.fn(() => {
      view.pendingBind = null;
      return true;
    }),
    renewPendingBind: vi.fn(() => false),
    callSlackTool: vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        view.pendingBind = {
          state: 'pending',
          authorizeUrl: firstUrl,
          teamId: 'T1',
          purpose: 'communications',
          reason: null,
          installUrl: null,
          intent: 'add',
          message: null,
        };
        authorizer.onUpdate({
          state: 'pending',
          teamId: 'T1',
          purpose: 'communications',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: firstUrl,
        });
        return { ok: true as const, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } };
      }
      return await new Promise<{ ok: false; error: { code: string; message: string } }>((resolve) => {
        releaseRefresh = resolve;
      });
    }),
  };
  const openCard = (input: Parameters<typeof openRetryableAuthorizationCard>[0]) =>
    openRetryableAuthorizationCard(input, {
      bridge: cards,
      openExternal: vi.fn(async () => {}),
      copy: { title: 'Allow Slack uploads', description: 'Billing' },
    });

  const firstAbort = new AbortController();
  const firstReq = authorizer.request(
    { sessionId: 'task-1', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: firstAbort.signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(cards.pendingSnapshots('task-1')).toHaveLength(1));

  view.pendingBind = null;
  authorizer.onUpdate({
    state: 'expired',
    teamId: 'T1',
    purpose: 'communications',
    slackUserId: null,
    slackUserName: null,
    message: null,
  });
  const card1 = cards.pendingSnapshots('task-1')[0].request;
  const target = { id: 1, isDestroyed: () => false, send: vi.fn() };
  cards.resolve(
    card1.requestId,
    { kind: 'plugin_setup', action: 'run_action', actionId: card1.steps[0].action!.id, expectedRevision: card1.revision },
    target,
  );
  await vi.waitFor(() => expect(callCount).toBe(2));

  firstAbort.abort();
  expect(await firstReq).toBe('cancelled');

  view.pendingBind = {
    state: 'pending',
    authorizeUrl: settingsUrl,
    teamId: 'T1',
    purpose: 'communications',
    reason: null,
    installUrl: null,
    intent: 'rebind',
    message: null,
  };
  releaseRefresh({ ok: false, error: { code: 'timeout', message: 'timeout' } });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(manager.cancelPendingBind).not.toHaveBeenCalled();
  expect(manager.snapshot().pendingBind?.authorizeUrl).toBe(settingsUrl);
});

it('still cancels a cancelled refresh bind when an intervening request fails early or refresh resolves with an error', async () => {
  const cards = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const authorizer = new SlackUploadAuthorizer();
  const firstUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=first&user_scope=files%3Awrite';
  const leakedUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=leaked&user_scope=files%3Awrite';
  let callCount = 0;
  let releaseRefresh!: (v: { ok: false; error: { code: string; message: string } }) => void;
  const view = {
    pendingBind: null as SlackHookView['pendingBind'],
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  const manager = {
    snapshot: () => view,
    cancelPendingBind: vi.fn(() => {
      view.pendingBind = null;
      return true;
    }),
    renewPendingBind: vi.fn(() => false),
    callSlackTool: vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        view.pendingBind = {
          state: 'pending',
          authorizeUrl: firstUrl,
          teamId: 'T1',
          purpose: 'communications',
          reason: null,
          installUrl: null,
          intent: 'add',
          message: null,
        };
        authorizer.onUpdate({
          state: 'pending',
          teamId: 'T1',
          purpose: 'communications',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: firstUrl,
        });
        return { ok: true as const, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } };
      }
      return await new Promise<{ ok: false; error: { code: string; message: string } }>((resolve) => {
        releaseRefresh = resolve;
      });
    }),
  };
  const openCard = (input: Parameters<typeof openRetryableAuthorizationCard>[0]) =>
    openRetryableAuthorizationCard(input, {
      bridge: cards,
      openExternal: vi.fn(async () => {}),
      copy: { title: 'Allow Slack uploads', description: 'Billing' },
    });

  const firstAbort = new AbortController();
  const firstReq = authorizer.request(
    { sessionId: 'task-1', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: firstAbort.signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(cards.pendingSnapshots('task-1')).toHaveLength(1));

  view.pendingBind = null;
  authorizer.onUpdate({
    state: 'expired',
    teamId: 'T1',
    purpose: 'communications',
    slackUserId: null,
    slackUserName: null,
    message: null,
  });
  const card1 = cards.pendingSnapshots('task-1')[0].request;
  const target = { id: 1, isDestroyed: () => false, send: vi.fn() };
  cards.resolve(
    card1.requestId,
    { kind: 'plugin_setup', action: 'run_action', actionId: card1.steps[0].action!.id, expectedRevision: card1.revision },
    target,
  );
  await vi.waitFor(() => expect(callCount).toBe(2));

  firstAbort.abort();
  expect(await firstReq).toBe('cancelled');

  const unavailableReq = await authorizer.request(
    { sessionId: 'task-2', teamId: 'T2', slackUserId: 'U1', current: () => true, signal: new AbortController().signal },
    manager,
    openCard,
  );
  expect(unavailableReq).toBe('unavailable');

  view.pendingBind = {
    state: 'pending',
    authorizeUrl: leakedUrl,
    teamId: 'T1',
    purpose: 'communications',
    reason: null,
    installUrl: null,
    intent: 'add',
    message: null,
  };
  releaseRefresh({ ok: false, error: { code: 'timeout', message: 'timeout' } });
  await vi.waitFor(() => expect(manager.cancelPendingBind).toHaveBeenCalledTimes(1));
  expect(manager.snapshot().pendingBind).toBeNull();
});

it('cancels a leaked pending bind when a same-team request receives the late pending push before its own tool call fails', async () => {
  const cards = new GhostSetupInteractionBridge({ broadcast: () => {} });
  const authorizer = new SlackUploadAuthorizer();
  const firstUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=first&user_scope=files%3Awrite';
  const leakedUrl = 'https://slack.com/oauth/v2/authorize?team=T1&state=leaked-same-team&user_scope=files%3Awrite';
  let callCount = 0;
  let releaseRefreshA!: (v: { ok: false; error: { code: string; message: string } }) => void;
  let releaseRequestB!: (v: { ok: false; error: { code: string; message: string } }) => void;
  const view = {
    pendingBind: null as SlackHookView['pendingBind'],
    bindings: [{ teamId: 'T1', slackUserId: 'U1', teamName: 'Billing', communicationsEnabled: true }],
  } as unknown as SlackHookView;
  const manager = {
    snapshot: () => view,
    cancelPendingBind: vi.fn(() => {
      view.pendingBind = null;
      return true;
    }),
    renewPendingBind: vi.fn(() => false),
    callSlackTool: vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        view.pendingBind = {
          state: 'pending',
          authorizeUrl: firstUrl,
          teamId: 'T1',
          purpose: 'communications',
          reason: null,
          installUrl: null,
          intent: 'add',
          message: null,
        };
        authorizer.onUpdate({
          state: 'pending',
          teamId: 'T1',
          purpose: 'communications',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: firstUrl,
        });
        return { ok: true as const, result: { status: 'authorization_required', teamId: 'T1', scope: 'files:write' } };
      }
      if (callCount === 2) {
        return await new Promise<{ ok: false; error: { code: string; message: string } }>((resolve) => {
          releaseRefreshA = resolve;
        });
      }
      return await new Promise<{ ok: false; error: { code: string; message: string } }>((resolve) => {
        releaseRequestB = resolve;
      });
    }),
  };
  const openCard = (input: Parameters<typeof openRetryableAuthorizationCard>[0]) =>
    openRetryableAuthorizationCard(input, {
      bridge: cards,
      openExternal: vi.fn(async () => {}),
      copy: { title: 'Allow Slack uploads', description: 'Billing' },
    });

  const firstAbort = new AbortController();
  const firstReq = authorizer.request(
    { sessionId: 'task-1', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: firstAbort.signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(cards.pendingSnapshots('task-1')).toHaveLength(1));

  view.pendingBind = null;
  authorizer.onUpdate({
    state: 'expired',
    teamId: 'T1',
    purpose: 'communications',
    slackUserId: null,
    slackUserName: null,
    message: null,
  });
  const card1 = cards.pendingSnapshots('task-1')[0].request;
  const target = { id: 1, isDestroyed: () => false, send: vi.fn() };
  cards.resolve(
    card1.requestId,
    { kind: 'plugin_setup', action: 'run_action', actionId: card1.steps[0].action!.id, expectedRevision: card1.revision },
    target,
  );
  await vi.waitFor(() => expect(callCount).toBe(2));

  firstAbort.abort();
  expect(await firstReq).toBe('cancelled');

  const secondReq = authorizer.request(
    { sessionId: 'task-2', teamId: 'T1', slackUserId: 'U1', current: () => true, signal: new AbortController().signal },
    manager,
    openCard,
  );
  await vi.waitFor(() => expect(callCount).toBe(3));

  view.pendingBind = {
    state: 'pending',
    authorizeUrl: leakedUrl,
    teamId: 'T1',
    purpose: 'communications',
    reason: null,
    installUrl: null,
    intent: 'add',
    message: null,
  };
  authorizer.onUpdate({
    state: 'pending',
    teamId: 'T1',
    purpose: 'communications',
    slackUserId: null,
    slackUserName: null,
    message: null,
    authorizeUrl: leakedUrl,
  });

  releaseRequestB({ ok: false, error: { code: 'timeout', message: 'timeout' } });
  expect(await secondReq).toBe('unavailable');
  expect(manager.cancelPendingBind).not.toHaveBeenCalled();

  releaseRefreshA({ ok: false, error: { code: 'timeout', message: 'timeout' } });
  await vi.waitFor(() => expect(manager.cancelPendingBind).toHaveBeenCalledTimes(1));
  expect(manager.snapshot().pendingBind).toBeNull();
});
