import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type NetFetch = (input: string | Request, init?: RequestInit) => Promise<Response>;
type TransportFactory = (args: {
  onAuthorizationEvent?: (event: import('@cindy/wechat-ilink').WechatAuthorizationEvent) => void;
}) => import('@cindy/wechat-ilink').TencentIlinkTransport;

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn<NetFetch>(),
  transportOptions: [] as { fetch: typeof fetch }[],
  createTransport: undefined as TransportFactory | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/synthetic', getVersion: () => '1.0.0' },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch: mocks.netFetch },
  shell: { openExternal: vi.fn() },
}));
vi.mock('@cindy/wechat-ilink', async importOriginal => {
  const original = await importOriginal<typeof import('@cindy/wechat-ilink')>();
  return {
    ...original,
    TencentIlinkTransport: class extends original.TencentIlinkTransport {
      constructor(options: ConstructorParameters<typeof original.TencentIlinkTransport>[0]) {
        super(options);
        mocks.transportOptions.push(options as { fetch: typeof fetch });
      }
    },
  };
});
vi.mock('@cindy/im', () => ({
  createIM: vi.fn(() => ({})),
  createDiscordIM: vi.fn(() => ({})),
  createDingTalkIM: vi.fn(() => ({})),
  createFeishuIM: vi.fn(() => ({})),
  createTelegramApiClient: vi.fn(),
  createWecomIM: vi.fn(() => ({})),
}));
vi.mock('../WechatIM', () => ({
  WECHAT_AUTH_BASE_URL: 'https://ilinkai.weixin.qq.com',
  WechatIM: class {
    constructor(options: { createTransport: TransportFactory }) {
      mocks.createTransport = options.createTransport;
    }
  },
}));
vi.mock('../compatibilityPolicy', () => ({
  WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG: {},
  WechatCompatibilityPolicyService: class {
    subscribe() {}
    isDisabled() { return false; }
  },
}));
vi.mock('../../../host-settings/managementAuthorization.js', () => ({ openManagementAuthorization: vi.fn() }));
vi.mock('../../../host-settings/managementCalls.js', () => ({ registerCloudImCall: vi.fn() }));
vi.mock('../../clientImControl.js', () => ({ routePersonalImCall: vi.fn() }));
vi.mock('../../../localDb/schema', () => ({ botProfiles: {} }));
vi.mock('../../../localDb/client/current', () => ({ getDbClient: vi.fn() }));
vi.mock('../../shared/botImConnectionStore', () => ({ personalFeishuReply: vi.fn() }));
vi.mock('../../shared/inboundFileStaging', () => ({ inboundFileStaging: {} }));
vi.mock('../../shared/imMediaCache.js', () => ({ createImMediaCache: vi.fn(() => ({})) }));
vi.mock('../../shared/chatSettingsStore', () => ({ imChatMembersAllowed: vi.fn() }));
vi.mock('../../shared/personalChannelIpc', () => ({ clearPersonalChannelState: vi.fn() }));
vi.mock('../../shared/guestGate', () => ({ imChatMemberSettingsBotId: vi.fn() }));
vi.mock('../../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../../imageCacheStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../../cindy-media/blobStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../../cindy-media/integrationCache', () => ({ integrationCacheGet: vi.fn(), integrationCachePut: vi.fn() }));
vi.mock('../../../cindy-media/ledger', () => ({ pinBlob: vi.fn() }));
vi.mock('../../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../discord/uiText', () => ({ discordUiText: {} }));
vi.mock('../../discord/channelAccessStore', () => ({ discordChannelAccessStore: {} }));
vi.mock('../../discord/finalTextStorage', () => ({ discordFinalTextStorage: vi.fn() }));
vi.mock('../../discord/gatewaySocket', () => ({ openDiscordWebSocket: vi.fn() }));
vi.mock('../../../maker-host/outbound-fetch.desktop.js', () => ({
  createOutboundHttpAgent: vi.fn(),
  guardedOutboundFetch: vi.fn(),
  outboundFetch: vi.fn(),
  resolveOutboundDispatcher: vi.fn(),
}));
vi.mock('../../telegram/uiText', () => ({ telegramUiText: {} }));
vi.mock('../../telegram/behaviorStore', () => ({
  patchTelegramBehavior: vi.fn(),
  patchTelegramPersona: vi.fn(),
  readTelegramBehavior: vi.fn(),
  readTelegramPersona: vi.fn(),
  setTelegramGroupActivation: vi.fn(),
}));
vi.mock('../../telegram/groupWindow', () => ({ listTelegramKnownGroups: vi.fn() }));
vi.mock('../../telegram/personalTransport.js', () => ({ createPersonalTelegramTransport: vi.fn(() => ({})) }));
vi.mock('../../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../accountScopeBridge', () => ({ imHostAccountScope: {} }));
vi.mock('../../imessage/storage', () => ({ blueBubblesStateStorage: {} }));
vi.mock('../../../appSessionState.js', () => ({ activeOwnerScopeKey: vi.fn() }));
vi.mock('../../ownerScopedStorage', () => ({ ownerScopedImSecrets: {}, assertOwnerScopeSettledForWrite: vi.fn() }));
vi.mock('../../accountBoundary', () => ({ captureImAccountGeneration: vi.fn(), isImAccountGenerationCurrent: vi.fn() }));
vi.mock('../../publicImageFetch', () => ({ fetchPublicImageBytes: vi.fn() }));
vi.mock('../../hostCore.js', () => ({ createBotImTransports: vi.fn(() => ({})), createWebhookReceivers: vi.fn(() => ({})) }));
vi.mock('../../feishu/lifecycleAnnouncements', () => ({ shouldAnnounceFeishuLifecycle: vi.fn() }));
vi.mock('../../transportText', () => ({}));
vi.mock('../../regionalClientHandoff.js', () => ({ regionalClientGate: { admits: () => false, run: vi.fn(), personalOwnership: vi.fn() } }));

let server: Server;
let origin = '';
let uploaded = 0;
let uploadType: string | undefined;
let declaredSize = 0;
let wechatFetch: typeof fetch;

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    if (request.url?.includes('getuploadurl')) {
      declaredSize = (JSON.parse(body.toString()) as { filesize: number }).filesize;
      response.end(JSON.stringify({ ret: 0, upload_param: 'synthetic' }));
      return;
    }
    uploaded = body.length;
    uploadType = request.headers['content-type'];
    response.setHeader('x-encrypted-param', 'uploaded');
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await import('../../host');
  mocks.createTransport!({});
  wechatFetch = mocks.transportOptions.at(-1)!.fetch;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  uploaded = 0;
  uploadType = undefined;
  mocks.netFetch.mockReset();
  mocks.netFetch.mockImplementation(async (input, init) => {
    if (new Headers(init?.headers).has('content-length')) throw new Error('net::ERR_INVALID_ARGUMENT');
    const { pathname, search } = new URL(String(input));
    return fetch(`${origin}${pathname}${search}`, init);
  });
});

it('forwards QR retry and recovery through the Electron transport factory', async () => {
  vi.useFakeTimers();
  try {
    mocks.netFetch
      .mockResolvedValueOnce(Response.json({ qrcode: 'qr-fixture', qrcode_img_content: 'https://weixin.qq.com/qr-fixture' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({
        status: 'confirmed', bot_token: 'fake-token', ilink_bot_id: 'bot-id',
        ilink_user_id: 'user-id', baseurl: 'https://ilinkai.weixin.qq.com',
      }));
    const onAuthorizationEvent = vi.fn();
    const transport = mocks.createTransport!({ onAuthorizationEvent });
    const { signal } = new AbortController();
    const challenge = await transport.beginAuthorization(signal);
    const binding = transport.waitAuthorization(challenge, signal);
    await vi.advanceTimersByTimeAsync(500);
    await expect(binding).resolves.toMatchObject({ botId: 'bot-id' });
    expect(onAuthorizationEvent.mock.calls).toEqual([
      [{ status: 'poll-retrying', code: 'HTTP_ERROR' }],
      [{ status: 'poll-recovered', code: 'HTTP_ERROR' }],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

describe('personal WeChat uploads through Electron', () => {
  it.each([262_144, 262_145, 1_048_577])('delivers a %i byte file stream', async size => {
    const bytes = Buffer.alloc(size, 7);
    const result = await mocks.createTransport!({}).uploadMedia({
      peerId: 'peer',
      fileName: 'synthetic.xlsx',
      kind: 'file',
      bytes: {
        byteLength: size,
        async *chunks() {
          for (let offset = 0; offset < size; offset += 65_536) yield bytes.subarray(offset, offset + 65_536);
        },
      },
    }, new AbortController().signal);
    expect(result.ref.byteLength).toBe(size);
    expect(uploaded).toBe(declaredSize);
    expect(uploadType).toBe('application/octet-stream');
    const [, init] = mocks.netFetch.mock.calls.at(-1)!;
    expect(init).toMatchObject({ method: 'POST', duplex: 'half', redirect: 'manual' });
    expect(init?.body).toBeInstanceOf(ReadableStream);
  });

  it.each<[string, () => HeadersInit]>([
    ['record', () => ({ 'cOnTeNt-LeNgTh': '3', 'X-Synthetic': 'kept' })],
    ['entries', () => [['CONTENT-LENGTH', '3'], ['X-Synthetic', 'kept']]],
    ['Headers', () => new Headers({ 'content-length': '3', 'X-Synthetic': 'kept' })],
  ])('drops only the length from %s without changing the caller', async (_name, build) => {
    mocks.netFetch.mockResolvedValue(new Response());
    const headers = build();
    const body = new ReadableStream();
    const signal = new AbortController().signal;
    const init = { method: 'POST', headers, body, signal, duplex: 'half', redirect: 'manual' } as RequestInit;
    await wechatFetch(new URL('https://synthetic.invalid/upload'), init);
    const [url, sent] = mocks.netFetch.mock.calls[0]!;
    expect(url).toBe('https://synthetic.invalid/upload');
    expect([...new Headers(sent?.headers)]).toEqual([['x-synthetic', 'kept']]);
    expect({ ...sent, headers }).toEqual(init);
    expect(sent?.body).toBe(body);
    expect(sent?.signal).toBe(signal);
    expect(init.headers).toBe(headers);
    expect(new Headers(headers).get('content-length')).toBe('3');
  });

  it('passes requests without a length through untouched', async () => {
    mocks.netFetch.mockResolvedValue(new Response());
    const init: RequestInit = { method: 'POST', headers: { 'X-Synthetic': 'kept' }, body: '{}' };
    await wechatFetch('https://synthetic.invalid/send', init);
    await wechatFetch('https://synthetic.invalid/read');
    expect(mocks.netFetch.mock.calls[0]![1]).toBe(init);
    expect(mocks.netFetch.mock.calls[1]![1]).toBeUndefined();
  });
});
