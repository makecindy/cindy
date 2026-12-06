/**
 * 群 lane 出站路由: open_id / chat_id / reply 三分支与回挂锚点领取语义。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const larkMocks = vi.hoisted(() => {
  const request = vi.fn<() => Promise<{ code: number; data?: unknown }>>(async () => ({ code: 0 }));
  const list = vi.fn<() => Promise<{ code: number; data: { items: Array<{
    message_id: string; thread_id: string; chat_id: string; deleted?: boolean;
    msg_type?: string; body?: { content: string };
  }> } }>>(async () => ({ code: 0, data: { items: [] } }));
  const create = vi.fn(async (payload: { params: unknown; data: { content: string } }) => {
    void payload;
    return { data: { message_id: 'om_created' } };
  });
  // 记录每次调用的 this(各自的 message 命名空间对象, 每个 Client 实例一个)—
  // 用于断言 openThread 的 reply/get/delete 是否 pin 在同一个 client 上。
  const replyOwners: unknown[] = [];
  const getOwners: unknown[] = [];
  const deleteOwners: unknown[] = [];
  const reply = vi.fn(
    function (
      this: unknown,
      payload: {
        path: unknown;
        data: unknown;
      },
    ): Promise<{ data: { message_id: string; thread_id?: string } }> {
      replyOwners.push(this);
      void payload;
      return Promise.resolve({ data: { message_id: 'om_replied', thread_id: 'omt_r1' } });
    },
  );
  const deleteMessage = vi.fn(
    function (this: unknown): Promise<{ code?: number; msg?: string; data?: object }> {
      deleteOwners.push(this);
      return Promise.resolve({ data: {} });
    },
  );
  const patch = vi.fn(
    async (_payload: { data: { content: string } }): Promise<{ code?: number; msg?: string; data?: object }> => ({ data: {} }),
  );
  const getMessage = vi.fn(
    function (
      this: unknown,
      payload: { path: unknown },
    ): Promise<{
      code?: number;
      msg?: string;
      data?: {
        items?: Array<{
          message_id?: string;
          upper_message_id?: string;
          thread_id?: string;
          chat_id?: string;
          msg_type?: string;
          deleted?: boolean;
          body?: { content: string };
          sender?: { sender_type: string; sender_name?: string };
          mentions?: Array<{ key: string; name?: unknown }>;
        }>;
      };
    }> {
      getOwners.push(this);
      void payload;
      return Promise.resolve({ data: { items: [] } });
    },
  );
  const upload = vi.fn(async ({ data }: { data: { file: AsyncIterable<unknown>; file_name: string } }) => {
    for await (const _chunk of data.file) { /* consume the SDK upload stream */ }
    return { file_key: 'synthetic_file' };
  });
  return { upload, request, list, create, reply, deleteMessage, getMessage, patch, replyOwners, getOwners, deleteOwners };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    request = larkMocks.request;
    im = {
      v1: {
        message: {
          list: larkMocks.list,
          create: larkMocks.create,
          reply: larkMocks.reply,
          delete: larkMocks.deleteMessage,
          get: larkMocks.getMessage,
          patch: larkMocks.patch,
        },
        messageReaction: { create: vi.fn(), delete: vi.fn() },
        image: { create: vi.fn() },
      },
      file: { create: larkMocks.upload },
    };
  },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.mock('../ownerGuard.js', () => ({
  firstAllowed: vi.fn(() => 'ou_owner'),
  check: vi.fn(() => true),
}));

vi.mock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import * as outbound from '../outbound.js';
import { FeishuIM } from '../index.js';
import type { IMHost } from '../../types.js';
import { FEISHU_CARD_REQUEST_MAX_BYTES, start } from '../streamingText.js';
import { buildReplyCardV2 } from '../cards.js';
import { messages } from '../messages.js';
import { createFeishuScope, runInScope } from '../moduleScope.js';

const creds = { appId: 'cli_test', appSecret: 'secret', service: 'feishu' as const };
const otherCreds = { appId: 'cli_other_account', appSecret: 'secret', service: 'feishu' as const };

/** 强制清掉同账号重连会保留的 opener/锚点, 避免用例互相泄漏。 */
function rebindFresh(next = creds): void {
  outbound.unbindClient();
  outbound.bindClient({ appId: 'cli_test_reset', appSecret: '', service: 'feishu' });
  outbound.unbindClient();
  outbound.bindClient(next);
}

describe('feishu outbound lane routing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    rebindFresh();
  });

  // #14318, unit: real transport payloads. Existing routing tests only checked
  // the destination and could not catch first-page-only name resolution.
  it('resolves unique aliases across pages and keeps ambiguous or protected text literal', async () => {
    const member = (member_id: string, name: string) => ({ member_id, name });
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [member('ou_a', 'Alex (小艾)'), member('ou_1', 'Sam')], has_more: true, page_token: 'next' } })
      .mockResolvedValueOnce({ code: 0, data: { items: [member('ou_2', 'Sam')], has_more: false } });
    const rest = '@Sam @Nobody `@Alex` ```\n@Alex\n``` x@Alex.com https://example.test/@Alex <at user_id="ou_old">@Alex</at>';
    await outbound.sendText('g/oc_here', '@小艾 ' + rest);
    expect(larkMocks.create.mock.calls[0][0].data.content).toBe(JSON.stringify({ text: '<at user_id="ou_a">小艾</at> ' + rest }));
    expect(larkMocks.request).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'open-apis/im/v1/chats/oc_here/members', params: expect.objectContaining({ page_token: 'next' }) }));
  });

  it('does not query membership for protected spans or private chats', async () => {
    await outbound.sendText('g/oc_here', '`@Alex` alex@example.test [link](https://example.test/?q=@Alex)');
    await outbound.sendText('ou_private', '@Alex');
    expect(larkMocks.request).not.toHaveBeenCalled();
  });

  it.each([
    { has_more: true }, // missing continuation
    { has_more: false, member_total: 2 }, // silently truncated roster
    { has_more: false, trigger_security_conf_limit: true }, // restricted visibility
  ])('retains the original text when the roster is incomplete: %j', async metadata => {
    larkMocks.request.mockResolvedValueOnce({
      code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], ...metadata },
    });
    await outbound.sendText('g/oc_here', '@Alex');
    expect(larkMocks.create.mock.calls[0][0].data.content).toBe(JSON.stringify({ text: '@Alex' }));
  });

  it('drops partial matches on a failed continuation and preserves the reply body', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: true, page_token: 'next' } })
      .mockRejectedValueOnce(new Error('page unavailable'));
    await outbound.replyText('om_here', '@Alex', 'g/oc_here');
    expect(larkMocks.request).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: JSON.stringify({ text: '@Alex' }) }) }));
  });

  it('writes card mentions on an explicit markdown reply and the personal bot final patch', async () => {
    const page = { code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } };
    larkMocks.request.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    await outbound.replyMarkdownText('om_here', '@Alex', 'g/oc_here');
    const data = expect.objectContaining({ content: expect.stringContaining(JSON.stringify('<at id="ou_a"></at>')) });
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ data }));
    const handle = await start('g/oc_here');
    await handle.finalize('@Alex');
    expect(larkMocks.patch).toHaveBeenLastCalledWith(expect.objectContaining({ data }));
    expect(larkMocks.request).toHaveBeenCalledTimes(2);
  });

  // #14337 (unit): an implicit reference label doubles as its lookup key.
  // Inspect the SDK card after mention resolution and CJK emphasis rendering.
  it.each(['reply', 'finalize'])('preserves reference keys and mentions CJK addresses on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const references = '[@Alex][] / [@Alex] / [https://example.test][]/(@Alex) / [https://example.test]/(@Alex)';
    const definitions = '\n\n[@Alex]: https://example.test/implicit\n[target]: https://example.test/full\n[https://example.test]: /docs';
    const input = references + ' / [@Alex][target] / **@Alex：**请处理' + definitions;
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const payload = sdk.mock.lastCall![0].data as { content: string };
    const mention = '<at id="ou_a"></at>';
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(
      references + ' / [' + mention + '][target] / **' + mention + '：** 请处理' + definitions,
    );
  });

  // #14337 (unit): a linked suffix can continue a visible name. Verify both
  // production card paths preserve the whole link and still mention plain text.
  it.each(['reply', 'finalize'])('keeps linked name continuations intact on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_short', name: 'Alex' }, { member_id: 'ou_long', name: 'Alexander' },
    ], has_more: false } });
    const linked = '@Alex[ander](https://example.test) / [@Alex](https://example.test)ander';
    const input = linked + ' / @Alex';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const payload = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(linked + ' / <at id="ou_short"></at>');
  });

  // #14337: AST positions omit a leading BOM, but SDK replacement ranges use the original text.
  it.each(['reply', 'finalize'])('matches original Markdown positions after a BOM on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_short', name: 'Alex' }, { member_id: 'ou_long', name: 'Alexander' },
    ], has_more: false } });
    const prefix = '\uFEFF@Alexa**nder** / @Alex[ander](https://example.test)';
    const input = prefix + ' / `@Alex` / **@Alex** / @Alexander';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).body.elements[0].content).toBe(
      prefix + ' / @Alex / **<at id="ou_short"></at>** / <at id="ou_long"></at>',
    );
  });

  // #14337 (unit): card rendering removes inline backticks. Inspect the SDK
  // body so a name continued by code cannot silently notify the shorter alias.
  it.each(['reply', 'finalize'])('checks inline code at the visible mention boundary on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_short', name: 'Alex' }, { member_id: 'ou_full', name: 'Alex_Dev' },
    ], has_more: false } });
    const input = '@Alex`_Dev` / **@Alex**`_Dev` / [@Alex](https://example.test)`_Dev` / `@Alex` / @Alex / @Alex_Dev';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const payload = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(
      '@Alex_Dev / **@Alex**_Dev / [@Alex](https://example.test)_Dev / @Alex / <at id="ou_short"></at> / <at id="ou_full"></at>',
    );
  });

  // #14337 (unit): the card strips unequal backtick runs even when CommonMark
  // sees ordinary text. Assert the actual SDK body and both independent IDs.
  it.each(['reply', 'finalize'])('preserves a name continued by unequal backtick runs on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_short', name: 'Alex' }, { member_id: 'ou_long', name: 'Alexander' },
    ], has_more: false } });
    const input = '@Alex``ander``` / @Alex / @Alexander';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const payload = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(
      '@Alexander / <at id="ou_short"></at> / <at id="ou_long"></at>',
    );
  });

  // #14337 (unit): attachment labels are upload metadata, and font tags
  // disappear from the visible name. Check the actual SDK upload and card.
  it('preserves the managed file label in the final upload', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ name: 'Alex', member_id: 'ou_short' }], has_more: false } });
    const url = new URL('../../../package.json', import.meta.url).href.replace(/^file:/, 'xdt-file:');
    await (await start('g/oc_here')).finalize('[Notes for @Alex](' + url + ') Ping @Alex');
    expect(larkMocks.upload.mock.lastCall?.[0].data.file_name).toBe('Notes for @Alex');
    expect(JSON.parse(larkMocks.patch.mock.lastCall![0].data.content).body.elements[0].content.trim()).toBe('Ping <at id="ou_short"></at>');
  });

  it('preserves the visible name across font tags in the reply', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { name: 'Alex', member_id: 'ou_short' }, { name: 'Alexander', member_id: 'ou_long' },
    ], has_more: false } });
    const colored = "@Alex<font color='red'>ander</font>";
    await outbound.replyMarkdownText('om_here', colored + ' / @Alex / @Alexander', 'g/oc_here');
    const payload = larkMocks.reply.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(colored + ' / <at id="ou_short"></at> / <at id="ou_long"></at>');
  });

  // #14337 (unit): use the SDK body including route fields and JSON escapes.
  it.each(['create', 'reply'])('keeps the serialized %s text within the mention budget', async route => {
    const id = 'ou_' + 'a'.repeat(32);
    const send = async (text: string) => {
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: id, name: 'A' }], has_more: false } });
      if (route === 'create') await outbound.sendText('g/oc_here', text);
      else await outbound.replyText('om_here', text, 'g/oc_here');
      return (route === 'create' ? larkMocks.create : larkMocks.reply).mock.lastCall![0].data as { content: string };
    };
    const names = ' @A'.repeat(2400);
    const sample = await send(names);
    const boundary = 'x'.repeat(150 * 1024 - Buffer.byteLength(JSON.stringify(sample))) + names;
    const fits = await send(boundary);
    expect(Buffer.byteLength(JSON.stringify(fits))).toBe(150 * 1024);
    expect(fits.content).toContain(id);
    const overflow = await send('x' + boundary);
    expect(JSON.parse(overflow.content).text === 'x' + boundary).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(overflow))).toBeLessThan(150 * 1024);
  });

  it.each(['text', 'markdown'])('preserves protocol-relative URLs in %s replies', async format => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const url = '//example.test/(@Alex)';
    const input = url + ' @Alex';
    if (format === 'text') await outbound.replyText('om_here', input, 'g/oc_here');
    else await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    const body = JSON.parse((larkMocks.reply.mock.lastCall![0].data as { content: string }).content);
    if (format === 'text') expect(body.text).toBe(url + ' <at user_id="ou_a">Alex</at>');
    else expect(body.body.elements[0].content).toBe(url + ' <at id="ou_a"></at>');
  });

  // #14337 (unit): check the rendered left boundary of link labels, and keep
  // destination scanning correct for short closed and unfinished fragments.
  it.each(['reply', 'finalize'])('keeps email-shaped link labels while mentioning standalone labels and prose on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex.dev' }], has_more: false } });
    const email = 'dev[**@Alex.dev**](mailto:dev@Alex.dev) / a{[@Alex.dev](mailto:a%7B@Alex.dev) / a{**@Alex.dev**';
    const label = '[@Alex.dev](dest)';
    const input = email + ' ' + label + ' @Alex.dev';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const payload = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(payload.content).body.elements[0].content).toBe(email + ' [<at id="ou_a"></at>](dest) <at id="ou_a"></at>');
  });

  it('preserves closed text destinations and scans past unfinished fragments', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const prefix = '[label](rel/(@Alex)) ](x](y ';
    await outbound.sendText('g/oc_here', prefix + '@Alex');
    expect(JSON.parse(larkMocks.create.mock.lastCall![0].data.content).text).toBe(prefix + '<at user_id="ou_a">Alex</at>');
  });

  // #14337 (unit): inspect actual plain-text SDK bodies on both routes.
  it.each(['create', 'reply'])('preserves balanced and escaped file destinations on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const links = '[docs](https://example.test/foo(bar)/(@Alex)) [x](rel/a\\)b/(@Alex)) [y](rel/a\\(b/(@Alex))'
      + ' [docs](<relative/(@Alex>) [x](<a b/) @Alex> "title")';
    const text = links + ' ](unfinished @Alex';
    if (route === 'create') await outbound.sendText('g/oc_here', text);
    else await outbound.replyText('om_here', text, 'g/oc_here');
    const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).text).toBe(links + ' ](unfinished <at user_id="ou_a">Alex</at>');
  });

  // #14337: a reference URL, title and key must survive both plain SDK routes.
  it.each(['create', 'reply'])('preserves reference definitions in plain text on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const definitions = '[docs][@Alex]\n\n[@Alex]: <relative/(@Alex)>\n  "Notes for @Alex"';
    const input = definitions + '\n\nNotify @Alex';
    if (route === 'create') await outbound.sendText('g/oc_here', input);
    else await outbound.replyText('om_here', input, 'g/oc_here');
    const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).text).toBe(definitions + '\n\nNotify <at user_id="ou_a">Alex</at>');
  });

  // #14337 (unit): preserve existing labels, resume after a closed label or
  // an unclosed label's line, and keep incomplete opening fragments literal.
  it.each(['create', 'reply'])('preserves mention tag boundaries in the outgoing text on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const closed = '<AT user_id="ou_old">@Alex</AT> <at user_id="ou_old">\r\n@Alex\n</at>';
    const unclosed = '<at user_id="ou_old"> @Alex';
    const mention = '<at user_id="ou_a">Alex</at>';
    const input = closed + ' @Alex ' + unclosed + '\n<at <at @Alex';
    if (route === 'create') await outbound.sendText('g/oc_here', input);
    else await outbound.replyText('om_here', input, 'g/oc_here');
    const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).text)
      .toBe(closed + ' ' + mention + ' ' + unclosed + '\n<at <at ' + mention);
  });

  // #14337 (unit): names inside opaque URI data must not notify a member.
  it.each(['send', 'reply', 'finalize'])('preserves non-hierarchical URIs on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const uris = 'mailto:team@example.test?subject=(@Alex) urn:example:note/(@Alex)';
    const input = uris + ' @Alex';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    if (route === 'send') expect(body.text).toBe(uris + ' <at user_id="ou_a">Alex</at>');
    else expect(body.body.elements[0].content).toBe(uris + ' <at id="ou_a"></at>');
  });

  // #14337: the SDK should receive the original URI spelling and only the intended recipient.
  it.each(['reply', 'finalize'])('preserves entity-encoded URIs on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const uris = 'mailto&colon;team@example.test?subject=(@Alex) / urn&#58;example:note/(@Alex) / &#47;&#47;example.test/(@Alex)';
    const joined = ' / mailto&col`on`;team@example.test?subject=(@Alex) / urn&#`58`;route/(@Alex)';
    const input = uris + joined + '&#32;@Alex';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).body.elements[0].content).toBe(uris + joined.replaceAll('`', '') + '&#32;<at id="ou_a"></at>');
  });

  // #14337: stripping code delimiters can join a URL prefix to a name in the following text.
  it.each(['reply', 'finalize'])('protects addresses continued across inline code on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const input = '`https://example.test`/(@Alex) / ``mailto``:team@example.test?subject=(@Alex) / `@Alex` / @Alex';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).body.elements[0].content).toBe(
      'https://example.test/(@Alex) / mailto:team@example.test?subject=(@Alex) / @Alex / <at id="ou_a"></at>',
    );
  });

  // #14337: the card strips unequal backtick runs even when the AST leaves them literal.
  it.each(['create', 'reply', 'finalize'])('preserves addresses joined by unequal backticks on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const input = 'mail``to`:team@example.test?subject=(@Alex) / @Alex';
    if (route === 'create') {
      const im = new FeishuIM({} as IMHost, { ipc: false });
      runInScope(im.scope, () => outbound.bindClient(creds));
      await im.sendMarkdownText('g/oc_here', input);
    } else if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'create' ? larkMocks.create : route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const card = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    expect(route === 'create' ? card.elements[0].text.content : card.body.elements[0].content).toBe(
      'mailto:team@example.test?subject=(@Alex) / <at id="ou_a"></at>',
    );
  });

  // #14337: punctuation in a dot-atom can look like a mention delimiter.
  it.each(['send', 'text reply', 'markdown reply', 'finalize'])('preserves unquoted mailboxes on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex.dev' }], has_more: false } });
    const addresses = 'a{@Alex.dev / team.ops+tag{@Alex.dev';
    const input = addresses + ',@Alex.dev';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'text reply') await outbound.replyText('om_here', input, 'g/oc_here');
    else if (route === 'markdown reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'finalize' ? larkMocks.patch : larkMocks.reply;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    if (route === 'send' || route === 'text reply') expect(body.text).toBe(addresses + ',<at user_id="ou_a">Alex.dev</at>');
    else expect(body.body.elements[0].content).toBe(addresses + ',<at id="ou_a"></at>');
  });

  // #14337: comments attached to a mailbox can contain names, just like surrounding prose.
  it.each(['send', 'text reply', 'markdown reply', 'finalize'])('preserves mailbox comments on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex' }, { member_id: 'ou_domain', name: 'mailguard.test' },
    ], has_more: false } });
    const mail = 'a(note,@Alex)@example.test / (from @Alex)"a b"@(via (team,@Alex))example.test(to @Alex) / b(close\\),@Alex)@example.test'
      + String.raw` / "sales\"desk,@Alex"(team)@example.test`;
    const spaced = ' / a (note,@Alex)@example.test / b\t(first) (also,@Alex) @example.test / c@\r\n (via,@Alex)example.test'
      + ' / a @example.test(note,@Alex) / b\t@mailguard.test(cc,@Alex) / c\r\n @host.test(via,@Alex)';
    const dotted = ' / a(note,@Alex).b@example.test / "a".(note,@Alex)b.c(team) @host.(via,@Alex)example.test'
      + ' / a(note,@Alex). b@example.test / "a,@Alex"\t.\r\n b . c@example.test'
      + ' / a@host .example.test(note,@Alex) / b@host.\r\n example\t. test(cc,@Alex)';
    const quoted = ' / "a,@Alex" @example.test / "b,@Alex"\t@\r\n example.test / "c,@Alex"\r\n\t@host.test';
    const quotedList = ' / a(note,"x)@example.test, "a,@Alex"@example.test'
      + ' / b(outer (inner "x))@example.test, ("c),@Alex"@mailguard.test) / "d(,@Alex)"@example.test'
      + ' / "q"@example.test(note,"x), "b,@Alex"@example.test'
      + ' / (note,"x) a@example.test, "a,@Alex"@example.test'
      + ' / (outer (note,"x)) a.b@example.test, "a,@Alex"@mailguard.test'
      + ' / "a@example.test, @Alex"@mailguard.test'
      + ' / (note,"x) "a,@Alex"@example.test / (note,"x) "@Alex"@mailguard.test';
    const angle = ' / Alex (note,@Alex) <team@example.test> (via (ops,@Alex)) / (from @Alex)\r\n\t< "a b"@example.test >';
    const display = ' / Alex (note,@Alex) Smith <team@example.test> / (ops,@Alex) A. "Sales Team"\r\n\tSmith <sales@example.test>';
    const groups = ' / Team (note,@Alex): team@example.test; / List (cc,@Alex): "Sales" <sales@example.test>, other@example.test; (end,@Alex)'
      + ' / Team (note,"x): team@example.test;, "a,@Alex"@example.test'
      + ' / Team (outer (note,"x)): "a,@Alex"@example.test; (end,"x), "@Alex"@mailguard.test';
    const international = ' / Alex (note,@Alex) 李 <team@example.test> / (cc,@Alex) Jose\u0301 李𠮷: ops@example.test;'
      + ' / 李(note,@Alex)@example.test / Cafe\u0301(note,@Alex).𠮷@例子.test'
      + ' / a@भारत.example.test(note,@Alex) / b@host.cafe\u0301(note,@Alex)'
      + ' / Alex (note,@Alex) 阿·李 <team@example.test> / 📨(cc,@Alex)@example.test';
    const protectedMail = mail + spaced + dotted + quoted + quotedList + angle + display + groups + international + ' / "a,\r\n @Alex\r\n\t@Alex"@example.test';
    const prose = ' / "ping @Alex" @Alex / "ping @Alex"\r\n@example.test / a(note,@Alex)..b@example.test / @Alex / "open\r\n(ping @Alex)"@example.test / "open\n (ping @Alex)"@example.test';
    const incomplete = ' / a@\u0301example.test(note,@Alex) / 李(note,@Alex) 继续，@Alex / (ping @Alex) 李 <team> / Task (ping @Alex): say hi; / (ping @Alex) <team> / (ping @Alex) <team@example.test'
      + ' / a(note,@Alex).\r\nb@example.test / a(note,@Alex). . b@example.test';
    const quotedMailbox = '"@Alex"@mailguard.test';
    const quotedNames = '"Hello" "@Alex!" / "@Alex" / “@Alex” / ‘@Alex’ / 「@Alex」 / "@Alex"';
    const input = '(ping @Alex), ' + protectedMail + prose + incomplete + '\n' + quotedNames + ' / ' + quotedMailbox + ' / ping @mailguard.test';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'text reply') await outbound.replyText('om_here', input, 'g/oc_here');
    else if (route === 'markdown reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'finalize' ? larkMocks.patch : larkMocks.reply;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    const plain = route === 'send' || route === 'text reply';
    const mention = plain ? '<at user_id="ou_a">Alex</at>' : '<at id="ou_a"></at>';
    expect(plain ? body.text : body.body.elements[0].content).toBe('(ping ' + mention + '), ' + protectedMail
      + (prose + incomplete).replaceAll('@Alex', mention) + '\n' + quotedNames.replaceAll('@Alex', mention) + ' / ' + quotedMailbox
      + ' / ping ' + (plain ? '<at user_id="ou_domain">mailguard.test</at>' : '<at id="ou_domain"></at>'));
  });

  // #14337: mailbox domains and member aliases may start with the same character reference.
  it.each(['reply', 'finalize'])('checks unquoted mailbox domains in visible text on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex.dev' }], has_more: false } });
    const mail = 'a{@&#65;lex.dev / a&lbrace;**@&#x41;lex.dev**';
    const input = mail + ' / @&#65;lex.dev';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    expect(body.body.elements[0].content).toBe(mail + ' / <at id="ou_a"></at>');
  });

  // #14337 (unit): a comma can separate recipients or belong to a quoted mailbox.
  it.each(['send', 'reply', 'finalize'])('mentions both comma-separated members on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex' }, { member_id: 'ou_s', name: 'Sam' },
    ], has_more: false } });
    const protectedText = String.raw` https://example.test/(@Alex,@Sam) team@example.test "a,@Alex"@example.test "b\"c @Sam"@[127.0.0.1]`;
    const input = '@Alex,@Sam' + protectedText + ' "ping @Alex"';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    if (route === 'send') expect(body.text).toBe('<at user_id="ou_a">Alex</at>,<at user_id="ou_s">Sam</at>' + protectedText + ' "ping <at user_id="ou_a">Alex</at>"');
    else expect(body.body.elements[0].content).toBe('<at id="ou_a"></at>,<at id="ou_s"></at>' + protectedText + ' "ping <at id="ou_a"></at>"');
  });

  // #14337: protect the visible mailbox while retaining the original Markdown in the SDK payload.
  it.each(['reply', 'finalize'])('preserves quoted mailboxes written with character references on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const mail = '&quot;a,@Alex&quot;@example.test / &#34;b,@Alex&#x22;&#64;example.test / &quot;c,**@Alex**&quot;@example.test';
    const input = mail + ' / &quot;ping @Alex&quot; / @Alex';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const data = sdk.mock.lastCall![0].data as { content: string };
    const mention = '<at id="ou_a"></at>';
    expect(JSON.parse(data.content).body.elements[0].content).toBe(mail + ' / &quot;ping ' + mention + '&quot; / ' + mention);
  });

  // #14337: a semicolon separates recipients in prose, including a formatted label.
  it.each(['send', 'reply', 'finalize'])('mentions semicolon-separated recipients on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex' }, { member_id: 'ou_s', name: 'Sam' },
    ], has_more: false } });
    const literal = ' https://example.test/(@Alex;@Sam) "a;@Sam"@example.test';
    const encodedEmail = route === 'send' ? '' : ' a&lbrace;@Sam';
    const input = '@Alex;@Sam;**@Sam**' + encodedEmail + literal + ' `@Alex;@Sam`';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    if (route === 'send') expect(body.text).toBe('<at user_id="ou_a">Alex</at>;<at user_id="ou_s">Sam</at>;**@Sam**' + literal + ' `@Alex;@Sam`');
    else expect(body.body.elements[0].content).toBe('<at id="ou_a"></at>;<at id="ou_s"></at>;**<at id="ou_s"></at>**' + encodedEmail + literal + ' @Alex;@Sam');
  });

  // #14337: an embedded candidate cannot disambiguate the complete roster name.
  it.each(['send', 'markdown reply', 'finalize'])('preserves an ambiguous full name on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_1', name: 'Team @Alex' }, { member_id: 'ou_2', name: 'Team @Alex' },
      { member_id: 'ou_a', name: 'Alex' },
    ], has_more: false } });
    const plain = route === 'send';
    const ambiguous = plain ? '@Team @Alex' : '@Team @Alex / @Team **@Alex**';
    const input = ambiguous + ',@Alex';
    if (plain) await outbound.sendText('g/oc_here', input);
    else if (route === 'markdown reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = plain ? larkMocks.create : route === 'finalize' ? larkMocks.patch : larkMocks.reply;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    expect(plain ? body.text : body.body.elements[0].content).toBe(ambiguous + ',' +
      (plain ? '<at user_id="ou_a">Alex</at>' : '<at id="ou_a"></at>'));
  });

  // #14337: resolution must check the boundary of the longest matching alias.
  it.each(['send', 'text reply', 'markdown reply', 'finalize'])('keeps an extended longer alias literal on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex' }, { member_id: 'ou_team', name: 'Alex+Team' },
    ], has_more: false } });
    const input = '@Alex+TeamX / @Alex+Team / @Alex';
    if (route === 'send') await outbound.sendText('g/oc_here', input);
    else if (route === 'text reply') await outbound.replyText('om_here', input, 'g/oc_here');
    else if (route === 'markdown reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'send' ? larkMocks.create : route === 'finalize' ? larkMocks.patch : larkMocks.reply;
    const body = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    if (route === 'send' || route === 'text reply') {
      expect(body.text).toBe('@Alex+TeamX / <at user_id="ou_team">Alex+Team</at> / <at user_id="ou_a">Alex</at>');
    } else expect(body.body.elements[0].content).toBe('@Alex+TeamX / <at id="ou_team"></at> / <at id="ou_a"></at>');
  });

  // #14337 (unit): shared-prefix lookups must retain ambiguous and protected text.
  it('matches repeated escaped names against the current roster by prefix', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex_A' }, { member_id: 'ou_b', name: 'Alex_B' },
      { member_id: 'ou_c', name: 'Alex_B' }, { member_id: 'ou_short', name: 'Alex' },
    ], has_more: false } });
    const literal = ' @Alex\\_B @Alex_Ax https://example.test/(@Alex_A)';
    await outbound.replyMarkdownText('om_here', '@Alex\\_A @Alex\\_A' + literal, 'g/oc_here');
    const data = larkMocks.reply.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).body.elements[0].content).toBe('<at id="ou_a"></at> <at id="ou_a"></at>' + literal);
  });

  // #14337 review: a Markdown delimiter may wrap a name or be escaped
  // before a real code span. Verify which SDK payloads can actually ping.
  it('converts emphasized Markdown names while keeping protected spans literal', async () => {
    const page = { code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } };
    const emphasized = '**@Alex** *@Alex* _@Alex_';
    await outbound.sendText('g/oc_here', emphasized);
    expect(larkMocks.request).not.toHaveBeenCalled();
    expect(larkMocks.create.mock.calls[0][0].data.content).toBe(JSON.stringify({ text: emphasized }));

    larkMocks.request.mockResolvedValueOnce(page);
    const protectedText = 'alex_@Alex.com https://example.test/*@Alex* _@Alex_other';
    await outbound.replyMarkdownText('om_here', emphasized + ' ' + protectedText, 'g/oc_here');
    const mention = '<at id="ou_a"></at>';
    const expected = '**' + mention + '** *' + mention + '* _' + mention + '_ ' + protectedText;
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining(JSON.stringify(expected)) }),
    }));
  });

  it('protects real Markdown code after an escaped backtick', async () => {
    await outbound.replyMarkdownText('om_here', 'Use \\` to write `hello @Alex`.', 'g/oc_here');
    expect(larkMocks.request).not.toHaveBeenCalled();
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining('@Alex') }),
    }));
  });

  // #14337 (unit): expansion fills the middle continuation; measure the entire
  // SDK body and reconstruct the answer so failed or truncated sends are visible.
  it.each(['create', 'reply'])('fits expanded final cards in the routed %s body', async route => {
    const id = 'ou_' + 'a'.repeat(32);
    const chat = 'oc_' + 'c'.repeat(32);
    const lane = route === 'create' ? 'g/' + chat : 'g/' + chat + '/omt_test';
    if (route === 'reply') {
      outbound.pushReplyAnchor(lane, 'om_opener');
      outbound.pushPatchableOpener(lane, 'om_opener', 'om_trigger');
      expect(outbound.claimPatchableOpener(lane)).toBe('om_opener');
      expect(outbound.rearmAnchorToTrigger(lane, 'om_opener')).toBe(true);
    }
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: id, name: 'A' }], has_more: false } });
    const handle = await start(lane);
    await handle.finalize(' @A'.repeat(1500));
    const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
    const continuations = sdk.mock.calls.slice(1).map(([request]) => request.data as { content: string });
    expect(continuations.length).toBeGreaterThanOrEqual(2);
    for (const body of continuations) {
      expect(body).toMatchObject(route === 'create' ? { receive_id: chat } : { reply_in_thread: true });
    }
    const bodies = [larkMocks.patch.mock.lastCall![0].data, ...continuations];
    const text = bodies.map(body => {
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
      return JSON.parse(body.content).body.elements[0].content;
    }).join('');
    expect(text.trim()).toBe((' <at id="' + id + '"></at>').repeat(1500).trim());
  });

  // #14337: real finalizer + synthetic member at the serialized 30 KB cut.
  it('keeps a generated mention whole when splitting a long single-line final card', async () => {
    const envelope = buildReplyCardV2({ text: 'x', imageMap: null, partNote: messages.streaming.partNote(98, 99) });
    const overhead = Buffer.byteLength(JSON.stringify({ content: JSON.stringify(envelope) })) - 1;
    const prefix = 'x'.repeat(FEISHU_CARD_REQUEST_MAX_BYTES - overhead - 8) + ' ';
    const suffix = ' end'.repeat(30);
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const handle = await start('g/oc_here');
    await handle.finalize(prefix + '@Alex' + suffix);
    expect(larkMocks.patch).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).toHaveBeenCalledTimes(2);
    const payloads = [larkMocks.patch.mock.calls[0][0].data, larkMocks.create.mock.calls[1][0].data];
    const parts = payloads.map(({ content }) => {
      expect(Buffer.byteLength(JSON.stringify({ content }))).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
      return JSON.parse(content).body.elements[0].content as string;
    });
    const mention = '<at id="ou_a"></at>';
    expect(parts.join('')).toBe(prefix + mention + suffix);
    expect(parts.filter(part => part.includes(mention))).toHaveLength(1);
  });

  it.each([
    '> ```js\n> const ticks = "```";\n> @Alex\n> ```',
    '- ```js\n  const ticks = "```";\n  @Alex\n  ```',
    '>     @Alex',
  ])('protects code inside a Markdown container: %s', async code => {
    await outbound.replyMarkdownText('om_here', code, 'g/oc_here');
    expect(larkMocks.request).not.toHaveBeenCalled();
  });

  // #14337: check code and the following mention in the exact plain SDK body.
  it.each(['create', 'reply'])('protects block and inline code in plain text on %s', async route => {
    const samples = [
      '> ```js\n> const ticks = "```";\n> @Alex\n> ```\n\n- ~~~js\n  const ticks = "~~~";\n  @Alex\n  ~~~',
      '>     @Alex\n\n- item\n\n      @Alex',
      'A lone ` here.\n\nExample: `hello @Alex`.\n\nMultiline: `hello\n@Alex`.',
      'Example ```\n@Alex',
    ];
    const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
    for (const code of samples) {
      const text = code + '\n\n**@Alex** @Alex';
      larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
      if (route === 'create') await outbound.sendText('g/oc_here', text);
      else await outbound.replyText('om_here', text, 'g/oc_here');
      const data = sdk.mock.lastCall![0].data as { content: string };
      expect.soft(JSON.parse(data.content).text).toBe(code + '\n\n**@Alex** <at user_id="ou_a">Alex</at>');
    }
  });

  it('resolves a nested list mention while leaving an indented code sample literal', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const code = '    - @Alex';
    const list = '- 分工\n    - ';
    await outbound.replyMarkdownText('om_here', code + '\n\n' + list + '@Alex 请处理', 'g/oc_here');
    const expected = code + '\n\n' + list + '<at id="ou_a"></at> 请处理';
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining(JSON.stringify(expected)) }),
    }));
  });

  // #14337: exercise candidate boundaries on the SDK reply payload. A
  // literal backtick in the previous paragraph must not open an inline span.
  it('protects actual inline code across soft breaks and respects paragraph boundaries', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const code = 'The backtick character is `.\n\nExample: `hello @Alex`.\n\nMultiline: `hello\n@Alex`.';
    await outbound.replyMarkdownText('om_here', code + ' Notify @Alex', 'g/oc_here');
    const body = larkMocks.reply.mock.calls[0][0].data as { content: string };
    const markdown: string = JSON.parse(body.content).body.elements[0].content;
    expect(markdown.match(/@Alex/g)).toHaveLength(2);
    expect(markdown).toMatch(/Notify <at id="ou_a"><\/at>$/);
  });

  it.each([
    ['[docs](https://example.test/foo(bar)/(@Alex)) and ', '@Alex', ''],
    ['|Name|Task|\n|---|---|\n|https://example.test/(@Alex)|', '@Alex', '|\n\nLiteral|@Alex|'],
  ])('preserves the surrounding Markdown while mentioning the intended member: %s', async (before, name, after) => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    await outbound.replyMarkdownText('om_here', before + name + after, 'g/oc_here');
    const expected = before + '<at id="ou_a"></at>' + after;
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining(JSON.stringify(expected)) }),
    }));
  });

  // #14337: match the displayed alias, but replace exactly its original source.
  it.each([
    { name: 'Alex_Dev', source: 'Alex\\_Dev', short: 'Alex' },
    { name: 'Alex_Dev', source: 'Alex&#95;Dev', short: 'Alex' },
    { name: '🦄 Alex', source: '🦄 Alex', short: 'Alex' },
    { name: '★ Lin', source: '★ Lin', short: 'Lin' },
  ])('sends the unique full member ID for @$source and preserves protected or ambiguous text', async ({ name, source, short }) => {
    const items = [{ member_id: 'ou_short', name: short }, { member_id: 'ou_full', name }];
    const page = (members: typeof items) => ({ code: 0, data: { items: members, has_more: false } });
    larkMocks.request.mockResolvedValueOnce(page(items)).mockResolvedValueOnce(page([...items, { member_id: 'ou_other', name }]));
    const protectedText = '[docs](https://example.test/(@Alex)) <at id="ou_old">@' + source + '</at>';
    const text = '请 @' + source + ' 确认。' + protectedText;
    await outbound.replyMarkdownText('om_here', text, 'g/oc_here');
    const expected = '请 <at id="ou_full"></at> 确认。' + protectedText;
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining(JSON.stringify(expected)) }),
    }));
    await outbound.replyMarkdownText('om_here', text, 'g/oc_here');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ content: expect.stringContaining(JSON.stringify(text)) }),
    }));
  });

  // #14337: the actual SDK body includes routing fields and the escaped card
  // JSON. Mention expansion must not make a previously deliverable tool send fail.
  it.each(['create', 'reply'] as const)('keeps a one-off %s card within the serialized request limit', async route => {
    const page = { code: 0, data: { items: [{ member_id: 'ou_' + 'a'.repeat(32), name: 'Alex' }], has_more: false } };
    const im = new FeishuIM({} as IMHost, { ipc: false });
    runInScope(im.scope, () => outbound.bindClient(creds));
    const send = async (body: string) => {
      larkMocks.request.mockResolvedValueOnce(page);
      if (route === 'create') await im.sendMarkdownText('g/oc_here', body);
      else await im.replyMarkdownText('om_here', body, 'g/oc_here');
      const sdk = route === 'create' ? larkMocks.create : larkMocks.reply;
      const data = sdk.mock.lastCall![0].data as { content: string };
      return { bytes: Buffer.byteLength(JSON.stringify(data)), content: data.content };
    };
    const names = ' @Alex'.repeat(40);
    const small = await send(names);
    expect(small.content).toContain(page.data.items[0].member_id);
    const boundary = 'x'.repeat(FEISHU_CARD_REQUEST_MAX_BYTES - small.bytes) + names;
    const fits = await send(boundary);
    expect(fits.bytes).toBe(FEISHU_CARD_REQUEST_MAX_BYTES);
    expect(fits.content).toContain(page.data.items[0].member_id);
    const overflow = await send('x' + boundary);
    expect(overflow.bytes).toBeLessThanOrEqual(FEISHU_CARD_REQUEST_MAX_BYTES);
    expect(overflow.content).toContain('x' + boundary);
    expect(larkMocks.request).toHaveBeenCalledTimes(3);
  });

  it('stops reading members as soon as the roster cannot fit the remaining page budget', async () => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: {
      items: [{ member_id: 'ou_a', name: 'Alex' }], member_total: 2500, has_more: true, page_token: 'next',
    } });
    await outbound.sendText('g/oc_here', '@Alex');
    expect(larkMocks.request).toHaveBeenCalledTimes(1);
    expect(larkMocks.create.mock.calls[0][0].data.content).toBe(JSON.stringify({ text: '@Alex' }));
  });

  // #14337: nested emphasis changes the source prefix but not the visible name boundary.
  it.each(['create', 'reply', 'finalize'])('checks the visible prefix across nested emphasis on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_a', name: 'Alex' }], has_more: false } });
    const protectedText = ' / team**_@Alex_** / **_@Alex_**ander';
    const input = '**_@Alex_** / _**@Alex**_' + protectedText;
    if (route === 'create') {
      const im = new FeishuIM({} as IMHost, { ipc: false });
      runInScope(im.scope, () => outbound.bindClient(creds));
      await im.sendMarkdownText('g/oc_here', input);
    } else if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'create' ? larkMocks.create : route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const card = JSON.parse((sdk.mock.lastCall![0].data as { content: string }).content);
    const content = route === 'create' ? card.elements[0].text.content : card.body.elements[0].content;
    const mention = '<at id="ou_a"></at>';
    expect(content).toBe('**_' + mention + '_** / _**' + mention + '**_' + protectedText);
  });

  // #14337: card formatting can join a short alias to the rest of another name.
  it.each(['reply', 'finalize'])('checks double-tilde name boundaries on %s', async route => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: { items: [
      { member_id: 'ou_a', name: 'Alex' }, { member_id: 'ou_full', name: 'Alexander' },
    ], has_more: false } });
    const input = '@Alex~~ander~~ / ~~@Alex~~ / @Alexander / ~@Alex~';
    if (route === 'reply') await outbound.replyMarkdownText('om_here', input, 'g/oc_here');
    else await (await start('g/oc_here')).finalize(input);
    const sdk = route === 'reply' ? larkMocks.reply : larkMocks.patch;
    const data = sdk.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(data.content).body.elements[0].content).toBe(
      '@Alex~~ander~~ / ~~<at id="ou_a"></at>~~ / <at id="ou_full"></at> / ~@Alex~',
    );
  });

  // #14337 (unit): Markdown emphasis can continue a visible name or surround
  // the whole sentence. Verify the recipient and source in the outgoing card.
  it.each([
    ['@Alex**ander**', '@Alex**ander**'],
    ['**@Alex**ander', '**@Alex**ander'],
    ['**@Alex**+Team', '**@Alex**+Team'],
    ['**@Alex**+TeamX', '**@Alex**+TeamX'],
    ['@Alex.**Dev**', '@Alex.**Dev**'],
    ['**@Alex 请处理**', '**<at id="ou_short"></at> 请处理**'],
    ['*@Alexander 请处理*', '*<at id="ou_long"></at> 请处理*'],
    ['_@Alex 请处理_', '_<at id="ou_short"></at> 请处理_'],
  ])('uses the visible name boundary in an emphasized Markdown reply: %s', async (text, expected) => {
    larkMocks.request.mockResolvedValueOnce({ code: 0, data: {
      items: [
        { member_id: 'ou_short', name: 'Alex' },
        { member_id: 'ou_long', name: 'Alexander' },
        { member_id: 'ou_team', name: 'Alex+Team' },
      ], has_more: false,
    } });
    await outbound.replyMarkdownText('om_here', text, 'g/oc_here');
    const body = larkMocks.reply.mock.lastCall![0].data as { content: string };
    expect(JSON.parse(body.content).body.elements[0].content).toBe(expected);
  });

  // Regression: companion streaming handles escape FeishuIM's ALS boundary when
  // an already-running agent emits events. Existing lane cases stayed in the
  // default scope. Exercise real start/outbound routing, with only the SDK faked
  // (unit tier): an unbound or different caller must never receive the patches.
  it.each([false, true])(
    'keeps streamed and final cards on their creating connection (caller connected=%s)',
    async (callerConnected) => {
      vi.useFakeTimers();
      if (!callerConnected) outbound.unbindClient();
      const companion = createFeishuScope({ host: null, secretKeyPrefix: 'companion' });
      const handle = await runInScope(companion, () => {
        outbound.bindClient(otherCreds);
        return start('ou_companion_owner');
      });
      const creator = larkMocks.create.mock.contexts.at(-1);
      handle.append('draft');
      await vi.advanceTimersByTimeAsync(1500);
      expect(larkMocks.patch).toHaveBeenCalledTimes(1);
      expect(larkMocks.patch.mock.contexts[0]).toBe(creator);

      handle.replace('revised');
      await vi.advanceTimersByTimeAsync(1500);
      await handle.finalize('finished');
      expect(larkMocks.patch).toHaveBeenCalledTimes(3);
      for (const client of larkMocks.patch.mock.contexts) expect(client).toBe(creator);
      expect(larkMocks.create.mock.contexts.at(-1)).toBe(creator);
      expect(larkMocks.create).toHaveBeenCalledTimes(1);
      expect(larkMocks.patch).toHaveBeenLastCalledWith(expect.objectContaining({
        path: { message_id: handle.messageId },
        data: expect.objectContaining({ content: expect.stringContaining('finished') }),
      }));
      expect(larkMocks.request).not.toHaveBeenCalled();
    },
  );

  it('recalls an empty companion reply in its own scope even from another connection', async () => {
    const companion = createFeishuScope({ host: null, secretKeyPrefix: 'companion' });
    const handle = await runInScope(companion, () => {
      outbound.bindClient(otherCreds);
      return start('ou_companion_owner');
    });
    await handle.finalize('');
    expect(larkMocks.request.mock.contexts.at(-1)).toBe(
      runInScope(companion, () => outbound.getBoundClient()),
    );
    expect(larkMocks.request).toHaveBeenLastCalledWith({
      method: 'DELETE',
      url: `open-apis/im/v1/messages/${handle.messageId}`,
    });
  });

  it.each([false, true])('final stays in its lane and does not consume the next queued turn (thread=%s)', async (thread) => {
    const lane = thread ? 'g/oc_chat/omt_topic' : 'g/oc_chat';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    expect(larkMocks.reply.mock.calls[0][0].path).toEqual({ message_id: 'om_first' });
    await handle.finalize('answer');
    if (!thread) expect(larkMocks.reply.mock.calls[0][0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).not.toHaveBeenCalled();
    expect(larkMocks.patch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: { message_id: handle.messageId },
      data: expect.objectContaining({ content: expect.stringContaining('answer') }),
    }));
    expect(larkMocks.request).not.toHaveBeenCalled();
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it.each([false, true])('failed final edit falls back in the same lane without taking the next turn (thread=%s)', async (thread) => {
    const lane = thread ? 'g/oc_chat/omt_topic' : 'g/oc_chat';
    outbound.pushReplyAnchor(lane, 'om_first');
    outbound.pushReplyAnchor(lane, 'om_second');
    const handle = await start(lane);
    larkMocks.patch.mockRejectedValueOnce(new Error('card no longer editable'));
    await handle.finalize('answer');
    if (thread) {
      expect(larkMocks.reply.mock.calls[1][0].path).toEqual({ message_id: 'om_first' });
      expect(larkMocks.create).not.toHaveBeenCalled();
    } else {
      expect(larkMocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_chat', content: expect.stringContaining('answer') }),
      }));
    }
    expect(larkMocks.request).not.toHaveBeenCalled();
    const next = await start(lane);
    expect(larkMocks.reply.mock.calls.at(-1)?.[0].path).toEqual({ message_id: 'om_second' });
    next.close();
  });

  it('sends p2p messages via open_id unchanged', async () => {
    await outbound.sendText('ou_someone', 'hi');
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'open_id' },
        data: expect.objectContaining({ receive_id: 'ou_someone' }),
      }),
    );
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  it('group lane: first send replies to the trigger anchor, later sends go to chat_id', async () => {
    outbound.pushReplyAnchor('g/oc_group1', 'om_trigger1');

    await outbound.sendText('g/oc_group1', 'first');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_trigger1' } }),
    );

    await outbound.sendText('g/oc_group1', 'second');
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_group1' }),
      }),
    );
  });

  it('topic lane: every send goes through the reply anchor', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');

    await outbound.sendText('g/oc_group1/omt_t1', 'a');
    await outbound.sendText('g/oc_group1/omt_t1', 'b');
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('topic lane without an anchor rejects instead of leaking into the main chat', async () => {
    await expect(outbound.sendText('g/oc_group1/omt_t1', 'x')).rejects.toThrow(/no reply anchor/);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  // PR #6330: real streaming final + outbound reply, rather than a mocked
  // rearm call. Existing tests covered pending openers but not claimed cards.
  // Unit tier: empty finalize followed by background text, no real I/O/waits.
  it.each(['same', 'changed-before', 'changed-during', 'new-round', 'delete-failed'])(
    'empty claimed opener preserves the next reply target (%s)', async (transition) => {
      const lane = 'g/oc_group1/omt_t1';
      outbound.pushReplyAnchor(lane, 'om_opener');
      outbound.pushPatchableOpener(lane, 'om_opener', 'om_trigger');
      const handle = await start(lane);
      const replaceAccount = () => {
        rebindFresh(otherCreds);
        outbound.pushReplyAnchor(lane, 'om_new');
        outbound.pushPatchableOpener(lane, 'om_new', 'om_new_trigger');
        outbound.claimPatchableOpener(lane);
      };
      if (transition === 'changed-before') replaceAccount();
      if (transition === 'changed-during') larkMocks.request.mockImplementationOnce(async () => {
        replaceAccount();
        return { code: 0 };
      });
      if (transition === 'new-round') larkMocks.request.mockImplementationOnce(async () => {
        outbound.pushReplyAnchor(lane, 'om_new');
        outbound.pushPatchableOpener(lane, 'om_new', 'om_new_trigger');
        outbound.claimPatchableOpener(lane);
        return { code: 0 };
      });
      if (transition === 'delete-failed') {
        larkMocks.request.mockRejectedValueOnce(new Error('delete failed'));
        await expect(handle.finalize('')).rejects.toThrow('delete failed');
      } else {
        await handle.finalize('');
      }
      if (transition === 'changed-before') expect(larkMocks.request).not.toHaveBeenCalled();
      await outbound.sendText(lane, 'background result');
      const expected = transition === 'same' ? 'om_trigger'
        : transition === 'delete-failed' ? 'om_opener' : 'om_new';
      expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
        path: { message_id: expected },
        data: expect.objectContaining(transition === 'same' ? { reply_in_thread: true } : {}),
      }));
    },
  );

  // Real transport state: a later registered opener must retain its own trigger.
  it.each(['streaming', 'consume'])('empty %s final does not consume a newer pending trigger', async (mode) => {
    const lane = 'g/oc_group1/omt_t1';
    outbound.pushReplyAnchor(lane, 'om_old');
    outbound.pushPatchableOpener(lane, 'om_old', 'om_old_trigger');
    const handle = await start(lane);
    const registerNext = () => {
      outbound.pushReplyAnchor(lane, 'om_next');
      outbound.pushPatchableOpener(lane, 'om_next', 'om_next_trigger');
    };
    if (mode === 'streaming') {
      larkMocks.request.mockImplementationOnce(async () => { registerNext(); return { code: 0 }; });
      await handle.finalize('');
    } else {
      registerNext();
      outbound.rearmAnchorToTrigger(lane, 'om_old');
    }
    await outbound.sendText(lane, 'old background result');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_old_trigger' } }));
    expect(outbound.getOpenerTrigger(lane)).toBe('om_next_trigger');
    const next = await start(lane);
    await next.finalize('');
    await outbound.sendText(lane, 'next background result');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({
      path: { message_id: 'om_next_trigger' }, data: expect.objectContaining({ reply_in_thread: true }),
    }));
  });

  it('restores a cold topic anchor before streaming a background result', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_deleted', thread_id: 'omt_t1', chat_id: 'oc_group1', deleted: true },
      { message_id: 'om_other', thread_id: 'omt_other', chat_id: 'oc_group1' },
      { message_id: 'om_saved', thread_id: 'omt_t1', chat_id: 'oc_group1' },
    ] } });
    await outbound.sendCardRaw('g/oc_group1/omt_t1', { body: 'background result' });
    await outbound.sendText('g/oc_group1/omt_t1', 'next result');
    expect(larkMocks.list).toHaveBeenCalledTimes(1);
    expect(larkMocks.list).toHaveBeenCalledWith({ params: {
      container_id_type: 'thread', container_id: 'omt_t1',
      sort_type: 'ByCreateTimeDesc', page_size: 50,
    } });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply).toHaveBeenLastCalledWith(expect.objectContaining({ path: { message_id: 'om_saved' } }));
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('keeps a newer inbound anchor when history lookup finishes', async () => {
    larkMocks.list.mockImplementationOnce(async () => {
      outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_live');
      return { code: 0, data: { items: [{ message_id: 'om_old', thread_id: 'omt_t1', chat_id: 'oc_group1' }] } };
    });
    await outbound.sendCardRaw('g/oc_group1/omt_t1', {});
    expect(larkMocks.reply).toHaveBeenCalledWith(expect.objectContaining({ path: { message_id: 'om_live' } }));
  });

  it('rejects anchor lookup completion after account replacement', async () => {
    larkMocks.list.mockImplementationOnce(async () => {
      rebindFresh(otherCreds);
      return { code: 0, data: { items: [{ message_id: 'om_old', thread_id: 'omt_t1', chat_id: 'oc_group1' }] } };
    });
    await expect(outbound.sendCardRaw('g/oc_group1/omt_t1', {})).rejects.toThrow(/account replaced/);
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('does not send an already resolved target through a replacement account', async () => {
    const sending = outbound.sendText('ou_someone', 'old account output');
    rebindFresh(otherCreds);
    await expect(sending).rejects.toThrow(/account was replaced/);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('sendCardRaw advances to the next queued anchor per round', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_q1');
    outbound.pushReplyAnchor('g/oc_g', 'om_q2');

    await outbound.sendCardRaw('g/oc_g', { body: 1 });
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q1' } }),
    );

    await outbound.sendCardRaw('g/oc_g', { body: 2 });
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: { message_id: 'om_q2' } }),
    );
  });

  it('delivers permission cards to the owner DM with the note prefixed', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_t');
    await outbound.sendInteractive(
      'g/oc_g',
      { body: '要执行危险操作', buttons: [] },
      { deliverToOwnerDm: true, ownerDmNote: '来自群聊的授权请求' },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'open_id' },
        data: expect.objectContaining({ receive_id: 'ou_owner' }),
      }),
    );
    const createArg = larkMocks.create.mock.calls[0]?.[0];
    expect(JSON.stringify(JSON.parse(createArg?.data.content ?? '{}'))).toContain(
      '来自群聊的授权请求',
    );
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  it('ignores deliverToOwnerDm for non-lane userIds', async () => {
    // 生产入口与可观察结果：feishu/outbound.routesOwnerDmCard。
    // Bug 或规则依据：与 sendInteractive(deliverToOwnerDm) 同一判据，群/话题返回 true、私聊返回 false。
    // 现有覆盖缺口：此前无 routesOwnerDmCard 单测。
    // 最小失败输入与 tier：unit，已绑定 owner 时检查 g/oc_g 与 ou_dm_user。
    expect(outbound.routesOwnerDmCard('g/oc_g')).toBe(true);
    expect(outbound.routesOwnerDmCard('ou_dm_user')).toBe(false);
    await outbound.sendInteractive(
      'ou_dm_user',
      { body: 'hi', buttons: [] },
      { deliverToOwnerDm: true },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ receive_id: 'ou_dm_user' }),
      }),
    );
  });

  it('resolves an exact reply message from the same chat', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent',
            chat_id: 'oc_group1',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: 'Omarchy @_user_1 发布了' }) },
            sender: { sender_type: 'user', sender_name: '张乾' },
            mentions: [{ key: '@_user_1', name: 'Quattro' }],
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent',
        author: '张乾',
        text: 'Omarchy @Quattro 发布了',
      },
    });
    expect(larkMocks.getMessage).toHaveBeenCalledWith({
      params: { user_id_type: 'open_id', with_sender_name: true },
      path: { message_id: 'om_parent' },
    });
  });

  it('replaces mention placeholders even when name is missing or not a string', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_nameless',
            chat_id: 'oc_group1',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: 'hi @_user_1 @_user_2' }) },
            sender: { sender_type: 'user', sender_name: 'Alice' },
            mentions: [{ key: '@_user_1' }, { key: '@_user_2', name: 42 }],
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_nameless', 'oc_group1')).resolves.toEqual({
      replyContext: { messageId: 'om_parent_nameless', author: 'Alice', text: 'hi @user @user' },
    });
  });

  it('retains quoted media references for bounded host downloads', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_image',
            chat_id: 'oc_group1',
            msg_type: 'image',
            body: { content: JSON.stringify({ image_key: 'img_parent' }) },
            sender: { sender_type: 'user', sender_name: 'Alice' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_image', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent_image',
        author: 'Alice', text: '[图片]',
      },
      attachments: [{ kind: 'image', imageKey: 'img_parent', messageId: 'om_parent_image' }],
    });
  });

  // Regression: message.get returns envelope + children; items[0] loses all content.
  // Unit tier, through the production reply/history entry; nested/foreign/deleted
  // children distinguish membership and resource-owner semantics, not source text.
  it('expands only descendants of the requested merged forward and preserves image ownership', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_foreign', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"private"}' } },
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
      { message_id: 'om_text', upper_message_id: 'om_bundle', msg_type: 'text', body: { content: '{"text":"first"}' }, sender: { sender_type: 'user', sender_name: 'Alice' } },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', msg_type: 'merge_forward' },
      { message_id: 'om_image', upper_message_id: 'om_nested', msg_type: 'image', body: { content: '{"image_key":"img_child"}' } },
      { message_id: 'om_deleted', upper_message_id: 'om_bundle', deleted: true, msg_type: 'text', body: { content: '{"text":"deleted"}' } },
      { message_id: 'om_unrelated', upper_message_id: 'om_elsewhere', msg_type: 'text', body: { content: '{"text":"unrelated"}' } },
      { message_id: 'om_cross_chat', upper_message_id: 'om_bundle', chat_id: 'oc_other', msg_type: 'text', body: { content: '{"text":"cross-chat"}' } },
    ] } });
    const result = await outbound.resolveReplyMessage('om_bundle', 'oc_group1');
    expect(result?.replyContext.text).toBe('[合并转发消息]\n[Alice] first\n[user] [合并转发消息]\n[user] [图片]\n[user] cross-chat');
    expect(result?.attachments).toEqual([{ kind: 'image', imageKey: 'img_child', messageId: 'om_image' }]);
  });

  it('expands nested envelopes whose descendants require another read', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_nested', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_nested', msg_type: 'text', body: { content: '{"text":"nested content"}' } },
    ] } });
    expect((await outbound.resolveReplyMessage('om_bundle', 'oc_group1'))?.replyContext.text).toContain('nested content');
  });

  it('includes merged-forward text and child resource ownership in group history', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_history', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_history', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_history', msg_type: 'image', body: { content: '{"image_key":"img_history"}' } },
    ] } });
    const page = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1' });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({
      messageId: 'om_history', text: '[合并转发消息]\n[user] [图片]',
      attachments: [{ kind: 'image', imageKey: 'img_history', messageId: 'om_child' }],
    });
  });

  // Unit regressions r4374812162, through the production history entry: excluded
  // envelopes must cause no reads, and nested reads must share the turn's budget.
  it('excludes the trigger and other topics before expanding merged history', async () => {
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_trigger', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
      { message_id: 'om_other_topic', chat_id: 'oc_group1', thread_id: 'omt_other', msg_type: 'merge_forward' },
      { message_id: 'om_kept', chat_id: 'oc_group1', thread_id: '', msg_type: 'text', body: { content: '{"text":"retained"}' } },
    ] } });
    const result = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', excludeMessageId: 'om_trigger' });
    expect(result.messages.map((item) => item.text)).toEqual(['retained']);
    expect(larkMocks.getMessage).not.toHaveBeenCalled();
  });

  it('shares merged-history reads across nested envelopes and pages', async () => {
    const mergeForwardReadBudget = { remaining: 2 };
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_bundle', chat_id: 'oc_group1', msg_type: 'merge_forward' },
      { message_id: 'om_nested', upper_message_id: 'om_bundle', msg_type: 'merge_forward' },
    ] } });
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_nested', msg_type: 'merge_forward' },
      { message_id: 'om_child', upper_message_id: 'om_nested', msg_type: 'text', body: { content: '{"text":"nested record"}' } },
    ] } });
    const first = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', mergeForwardReadBudget });
    expect(first.messages[0]?.text).toContain('nested record');
    larkMocks.list.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_older_bundle', chat_id: 'oc_group1', thread_id: '', msg_type: 'merge_forward' },
      { message_id: 'om_text', chat_id: 'oc_group1', thread_id: '', msg_type: 'text', body: { content: '{"text":"older text"}' } },
    ] } });
    const second = await outbound.fetchChatHistoryPage({ chatId: 'oc_group1', pageToken: 'older', mergeForwardReadBudget });
    expect(second.messages.map((item) => item.text)).toEqual(['older text', '[合并转发消息：读取预算已用完]']);
    expect(larkMocks.getMessage).toHaveBeenCalledTimes(2);
  });

  it('keeps an unreadable merged forward visible rather than dropping it', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({ code: 0, data: { items: [
      { message_id: 'om_empty', chat_id: 'oc_group1', msg_type: 'merge_forward' },
    ] } });
    expect((await outbound.resolveReplyMessage('om_empty', 'oc_group1'))?.replyContext.text).toContain('未能读取子消息');
  });

  it('extracts markdown from a replied bot v2 interactive card', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_card',
            chat_id: 'oc_group1',
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({
                schema: '2.0',
                config: { update_multi: true },
                body: {
                  elements: [{ tag: 'markdown', content: '这是上一条完整答案' }],
                },
              }),
            },
            sender: { sender_type: 'app', sender_name: 'Cindy' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_card', 'oc_group1')).resolves.toEqual({
      replyContext: {
        messageId: 'om_parent_card',
        author: 'Cindy',
        text: '这是上一条完整答案',
        isBot: true,
      },
    });
  });

  it('returns null for an interactive parent whose card text cannot be recovered', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent_template',
            chat_id: 'oc_group1',
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({ type: 'template', data: { template_id: 'ctp_x' } }),
            },
            sender: { sender_type: 'app', sender_name: 'Cindy' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent_template', 'oc_group1')).resolves.toBeNull();
  });

  it('drops a reply parent that does not belong to the triggering chat', async () => {
    larkMocks.getMessage.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_parent',
            chat_id: 'oc_other',
            msg_type: 'text',
            body: { content: JSON.stringify({ text: '不应带出' }) },
            sender: { sender_type: 'user', sender_name: 'Other' },
          },
        ],
      },
    });

    await expect(outbound.resolveReplyMessage('om_parent', 'oc_group1')).resolves.toBeNull();
  });

  it('openThread replies with a patchable card + reply_in_thread + uuid, returns opened', async () => {
    const res = await outbound.openThread('om_root1');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_root1' },
        data: expect.objectContaining({
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: 'om_root1',
        }),
      }),
    );
    expect(res).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
  });

  it('openThread is idempotent per trigger message (duplicate delivery opens no second topic)', async () => {
    const first = outbound.openThread('om_root2');
    const second = outbound.openThread('om_root2');
    expect(await first).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    expect(await second).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    // 并发/重复调用只打一次 API — 飞书重投同一条 @ 事件不会开出多个话题。
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
  });

  it('openThread recovers the thread_id via message.get when the reply response lacks it', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockResolvedValueOnce({
      data: { items: [{ thread_id: 'omt_recovered' }] },
    });
    const res = await outbound.openThread('om_root3');
    expect(res).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_recovered' });
    expect(larkMocks.getMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('openThread recalls the opener and returns degraded when thread_id is unrecoverable', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockResolvedValueOnce({ data: { items: [] } });
    await expect(outbound.openThread('om_root4')).resolves.toEqual({ kind: 'degraded' });
    // 开场白已发出但拿不到话题 id: 撤回它再降级, 不让「回复都在里面」误导。
    expect(larkMocks.deleteMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
  });

  it('openThread recalls the opener and returns degraded when message.get itself fails', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    await expect(outbound.openThread('om_root5')).resolves.toEqual({ kind: 'degraded' });
    expect(larkMocks.deleteMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_replied' },
    });
  });

  it('openThread returns orphaned (not degraded) when recall fails too', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    larkMocks.deleteMessage.mockRejectedValueOnce(new Error('delete failed'));
    await expect(outbound.openThread('om_root6')).resolves.toEqual({
      kind: 'orphaned',
      openerMessageId: 'om_replied',
    });
  });

  it('openThread treats a business-error delete response as failed recall (orphaned)', async () => {
    larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_replied' } });
    larkMocks.getMessage.mockRejectedValueOnce(new Error('get failed'));
    // SDK 对业务错误不抛异常 — 2xx 响应带非零 code 时撤回并未成功。
    larkMocks.deleteMessage.mockResolvedValueOnce({ code: 99991672, msg: 'no permission' });
    await expect(outbound.openThread('om_root7')).resolves.toEqual({
      kind: 'orphaned',
      openerMessageId: 'om_replied',
    });
  });

  it('openThread returns degraded instead of throwing when the API fails', async () => {
    larkMocks.reply.mockRejectedValueOnce(new Error('no thread permission'));
    await expect(outbound.openThread('om_root8')).resolves.toEqual({ kind: 'degraded' });
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('openThread retries an uncertain timeout with the same uuid and recovers', async () => {
    larkMocks.reply
      .mockRejectedValueOnce(Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ETIMEDOUT' }))
      .mockResolvedValueOnce({ data: { message_id: 'om_recovered', thread_id: 'omt_recovered' } });
    await expect(outbound.openThread('om_root_timeout')).resolves.toEqual({
      kind: 'opened',
      messageId: 'om_recovered',
      threadId: 'omt_recovered',
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
    expect(larkMocks.reply.mock.calls.every((call) => {
      const data = call[0]?.data as { uuid?: string } | undefined;
      return data?.uuid === 'om_root_timeout';
    })).toBe(true);
  });

  it('openThread does not degrade after bounded uncertain retries still have no receipt', async () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    larkMocks.reply
      .mockRejectedValueOnce(reset)
      .mockRejectedValueOnce(reset)
      .mockRejectedValueOnce(reset);
    await expect(outbound.openThread('om_root_unconfirmed')).resolves.toEqual({
      kind: 'unconfirmed',
    });
    expect(larkMocks.reply).toHaveBeenCalledTimes(3);
    expect(larkMocks.deleteMessage).not.toHaveBeenCalled();
    // 不是稳定结论: 清缓存后下一次调用会重新打 API。
    await expect(outbound.openThread('om_root_unconfirmed')).resolves.toEqual({
      kind: 'opened',
      messageId: 'om_replied',
      threadId: 'omt_r1',
    });
  });

  it('evictOpenThreadOutcome drops the cached result so the next call retries the API', async () => {
    // 第一次失败(degraded)会被缓存; 放弃路径 evict 后, 重投应重新打 API。
    larkMocks.reply.mockRejectedValueOnce(new Error('old client gone'));
    await expect(outbound.openThread('om_root9')).resolves.toEqual({ kind: 'degraded' });

    outbound.evictOpenThreadOutcome('om_root9');
    const retried = await outbound.openThread('om_root9');
    expect(retried).toEqual({ kind: 'opened', messageId: 'om_replied', threadId: 'omt_r1' });
    expect(larkMocks.reply).toHaveBeenCalledTimes(2);
  });

  it('recallOwnMessage returns true on success and false on business error or throw', async () => {
    await expect(outbound.recallOwnMessage('om_ok')).resolves.toBe(true);
    larkMocks.deleteMessage.mockResolvedValueOnce({ code: 99991672, msg: 'rejected' });
    await expect(outbound.recallOwnMessage('om_rejected')).resolves.toBe(false);
    larkMocks.deleteMessage.mockRejectedValueOnce(new Error('network down'));
    await expect(outbound.recallOwnMessage('om_throw')).resolves.toBe(false);
  });

  it('updateInteractive / patchCardRaw reject HTTP 200 with a non-zero Feishu code', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_t', 'om_anchor');
    larkMocks.patch.mockResolvedValueOnce({ code: 99991663, msg: 'card not editable' });
    await expect(
      outbound.updateInteractive('om_opener', { body: '终态', buttons: [] }),
    ).rejects.toThrow(/99991663|card not editable/);

    larkMocks.patch.mockResolvedValueOnce({ code: 230002, msg: 'permission denied' });
    await expect(outbound.patchCardRaw('om_opener', { schema: '2.0' })).rejects.toThrow(
      /230002|permission denied/,
    );

    larkMocks.patch.mockResolvedValueOnce({ code: 0, data: {} });
    await expect(
      outbound.updateInteractive('om_opener', { body: 'ok', buttons: [] }),
    ).resolves.toBeUndefined();
    larkMocks.patch.mockResolvedValueOnce({ data: {} });
    await expect(outbound.patchCardRaw('om_opener', { schema: '2.0' })).resolves.toBeUndefined();
  });

  it('openThread pins recovery/recall to the client that created the opener', async () => {
    const creds2 = { appId: 'cli_other', appSecret: 'secret2', service: 'feishu' as const };
    const replyBase = larkMocks.replyOwners.length;
    const getBase = larkMocks.getOwners.length;
    const deleteBase = larkMocks.deleteOwners.length;
    larkMocks.reply.mockImplementationOnce(function (this: unknown) {
      larkMocks.replyOwners.push(this);
      return Promise.resolve({ data: { message_id: 'om_replied' } });
    });
    // message.get 执行期间换账号: bindClient(creds2) 后返回空 items —
    // 补查与撤回必须仍走创建开场白的那条连接, 不能打到新账号的 client。
    larkMocks.getMessage.mockImplementationOnce(function (this: unknown, payload: { path: unknown }) {
      larkMocks.getOwners.push(this);
      void payload;
      outbound.bindClient(creds2);
      return Promise.resolve({ data: { items: [] } });
    });
    await expect(outbound.openThread('om_pin1')).resolves.toEqual({ kind: 'degraded' });

    const replyCtx = larkMocks.replyOwners[replyBase];
    const getCtx = larkMocks.getOwners[getBase];
    const delCtx = larkMocks.deleteOwners[deleteBase];
    expect(getCtx).toBe(replyCtx);
    expect(delCtx).toBe(replyCtx);
  });

  it('账号替换后清空群 lane 锚点, 不再 reply 到旧账号的触发消息', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_old');
    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    await outbound.sendText('g/oc_g', 'later');
    expect(larkMocks.reply).not.toHaveBeenCalled();
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ params: { receive_id_type: 'chat_id' } }),
    );
  });

  it('rearmAnchorToTrigger: 回拨到触发消息的回复带 reply_in_thread 落回话题', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p9', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p9', 'om_opener', 'om_trigger');
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p9')).toBe('om_opener');

    // patch 失败撤回开场白卡后: 回拨锚点到触发消息。
    expect(outbound.rearmAnchorToTrigger('g/oc_g/omt_p9', 'om_opener')).toBe(true);
    await outbound.sendText('g/oc_g/omt_p9', '兜底回复');
    expect(larkMocks.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_trigger' },
        data: expect.objectContaining({ reply_in_thread: true }),
      }),
    );
    // 触发记录一次性消费 — 再次回拨返回 false。
    expect(outbound.rearmAnchorToTrigger('g/oc_g/omt_p9', 'om_opener')).toBe(false);
  });

  it('暂存队列容量淘汰记录 opener id, 连接恢复时撤回(不留思考卡)', async () => {
    for (let i = 0; i < 51; i++) {
      outbound.deferOpenerConsume({ userId: `g/oc_g/omt_ev${i}`, openerId: `om_ev${i}`, markdown: 'x' });
    }
    const pending = outbound.drainDeferredOpenerConsumes();
    expect(pending).toHaveLength(50);
    const evicted = outbound.drainEvictedOpeners();
    expect(evicted).toEqual(['om_ev0']);
  });

  it('claimPatchableOpener consumes the registered opener exactly once', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p1', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p1', 'om_opener');

    expect(outbound.claimPatchableOpener('g/oc_g/omt_p1')).toBe('om_opener');
    // 第二次认领必须是 null — 同话题下一条真消息不能复用旧开场白卡 id。
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p1')).toBeNull();
  });

  it('账号替换后 pending opener 不可再被认领', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p2', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p2', 'om_opener');

    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p2')).toBeNull();
  });

  it('明确清除凭证(forgetBoundAccount)后同凭证重绑不保留旧 opener', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_p8', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_p8', 'om_opener', 'om_trigger');

    // 登出(clearAndDisconnect): stop → forgetBoundAccount → 之后重新保存
    // 相同凭证 — 不得被误判为同账号 transport 重连, 旧 opener 不保留。
    outbound.unbindClient();
    outbound.forgetBoundAccount();
    outbound.bindClient(creds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_p8')).toBeNull();
  });

  it('同账号重连(rebind 同凭证)保留 pending opener, 仍可被认领', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_keep', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_keep', 'om_opener');

    // reconnectSavedCredentials: stop → unbind → start → bind 同凭证。
    // host 可能还在回翻群历史, turn 未认领开场白 — 重连后必须还能 patch。
    outbound.unbindClient();
    outbound.bindClient(creds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_keep')).toBe('om_opener');
  });

  it('同账号重连保留话题锚点, 后续出站仍能 reply 不丢进群主流', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_keep2', 'om_anchor');

    outbound.unbindClient();
    outbound.bindClient(creds);
    await outbound.sendText('g/oc_g/omt_keep2', 'after-reconnect');
    expect(larkMocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({ path: { message_id: 'om_anchor' } }),
    );
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('账号真正替换(appId 变化)时清空 pending opener 与话题锚点', async () => {
    outbound.pushReplyAnchor('g/oc_g/omt_drop', 'om_opener');
    outbound.pushPatchableOpener('g/oc_g/omt_drop', 'om_opener');

    outbound.unbindClient();
    outbound.bindClient(otherCreds);
    expect(outbound.claimPatchableOpener('g/oc_g/omt_drop')).toBeNull();
    await expect(outbound.sendText('g/oc_g/omt_drop', 'after-switch')).rejects.toThrow(
      /no reply anchor/,
    );
  });
});

describe('feishu card lane registry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rebindFresh();
  });

  it('registers topic-lane cards and resolves them back to the same lane', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    const { messageId } = await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出', payload: { botAppId: 'cli_x' } }],
    });
    expect(messageId).toBe('om_replied');
    expect(outbound.resolveCardLane('om_replied', 'oc_group1')).toBe('g/oc_group1/omt_t1');
  });

  it('registers plain group-lane cards (openThread 失败降级路径)', async () => {
    outbound.pushReplyAnchor('g/oc_group1', 'om_trigger1');
    const { messageId } = await outbound.sendInteractive('g/oc_group1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane(messageId, 'oc_group1')).toBe('g/oc_group1');
  });

  it('does not register p2p (DM) cards — callback keeps the open_id', async () => {
    await outbound.sendInteractive('ou_dm_user', {
      body: 'hi',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane('om_created', 'ou_dm_user')).toBeNull();
  });

  it('does not register deliverToOwnerDm cards (they live in the owner DM)', async () => {
    outbound.pushReplyAnchor('g/oc_g', 'om_t');
    const { messageId } = await outbound.sendInteractive(
      'g/oc_g',
      { body: '要执行危险操作', buttons: [{ id: 'permission:allow:once', label: '允许' }] },
      { deliverToOwnerDm: true },
    );
    expect(larkMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ receive_id: 'ou_owner' }) }),
    );
    expect(outbound.resolveCardLane(messageId, 'oc_g')).toBeNull();
  });

  it('rejects a lane lookup whose chatId does not match the callback chat', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    expect(outbound.resolveCardLane('om_replied', 'oc_another_group')).toBeNull();
  });

  it('unbindClient clears the registry (no cross-generation mismatch)', async () => {
    outbound.pushReplyAnchor('g/oc_group1/omt_t1', 'om_topic_trigger');
    await outbound.sendInteractive('g/oc_group1/omt_t1', {
      body: 'pick',
      buttons: [{ id: 'control:exit', label: '退出' }],
    });
    outbound.unbindClient();
    expect(outbound.resolveCardLane('om_replied', 'oc_group1')).toBeNull();
  });
});

describe('private notification topic output', () => {
  beforeEach(() => { vi.clearAllMocks(); rebindFresh(); });

  it('keeps text, interactive cards and streaming openers on the explicit topic root', async () => {
    await outbound.sendText('ou_owner', 'first', { threadTs: 'om_notification_a' });
    await outbound.sendInteractive('ou_owner', { body: 'approval', buttons: [] }, {
      threadTs: 'om_notification_b', deliverToOwnerDm: true,
    });
    await outbound.sendCardRaw('ou_owner', { elements: [] }, { threadTs: 'om_notification_a' });
    expect(larkMocks.reply.mock.calls.map(([p]) => p.path)).toEqual([
      { message_id: 'om_notification_a' }, { message_id: 'om_notification_b' }, { message_id: 'om_notification_a' },
    ]);
    for (const [p] of larkMocks.reply.mock.calls) {
      expect(p.data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    }
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  // 测试价值(#9245): 生产入口是 sendText → createMessage。合并转发根/不能开话题的
  // 单聊对 reply_in_thread 回 230072, 修复前这次失败把「不支持」提示一起吞掉。
  // 成功的私聊话题回复仍带 reply_in_thread(上一条用例)。最小失败输入: threadTs
  // 指向的回复先被 230072 拒绝。tier: unit。
  it.each(['thrown', 'body'] as const)(
    'retries without reply_in_thread when Feishu rejects the topic reply (230072 %s, #9245)',
    async (shape) => {
      if (shape === 'thrown') {
        const err = new Error('reply in thread not supported') as Error & {
          response?: { data?: { code: number } };
        };
        err.response = { data: { code: 230072 } };
        larkMocks.reply.mockRejectedValueOnce(err);
      } else {
        larkMocks.reply.mockResolvedValueOnce({
          code: 230072,
          msg: 'reply in thread not supported',
          data: { message_id: '' },
        } as unknown as { data: { message_id: string } });
      }
      larkMocks.reply.mockResolvedValueOnce({ data: { message_id: 'om_plain_reply' } });
      const { messageId } = await outbound.sendText('ou_owner', '合并转发内容读取失败', {
        threadTs: 'om_merge_root',
      });
      expect(messageId).toBe('om_plain_reply');
      expect(larkMocks.reply).toHaveBeenCalledTimes(2);
      expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
      expect(larkMocks.reply.mock.calls[1]?.[0].data).not.toHaveProperty('reply_in_thread');
      expect(larkMocks.reply.mock.calls[1]?.[0].path).toEqual({ message_id: 'om_merge_root' });
      expect(larkMocks.create).not.toHaveBeenCalled();
    },
  );

  it('rejects thread ids used as message ids without falling back to the main chat', async () => {
    await expect(outbound.sendText('ou_owner', 'hello', { threadTs: 'omt_thread' })).rejects.toThrow();
    expect(larkMocks.create).not.toHaveBeenCalled();
    expect(larkMocks.reply).not.toHaveBeenCalled();
  });

  // 测试价值(#9313 review): 合并转发根对 reply_in_thread 的拒绝是确定性的。
  // 修复前每次出站都先写一次注定失败的 reply_in_thread 再降级, 一条多段答案
  // 每条消息都多一次 API 往返。最小失败输入: 同一个根先被 230072 拒绝, 再发一次。
  it('remembers a rejected topic root and replies directly next time (#9313)', async () => {
    larkMocks.reply.mockResolvedValueOnce({
      code: 230072,
      msg: 'reply in thread not supported',
      data: { message_id: '' },
    } as unknown as { data: { message_id: string } });
    larkMocks.reply.mockResolvedValue({ data: { message_id: 'om_plain_reply' } });

    await outbound.sendText('ou_owner', '第一条', { threadTs: 'om_merge_root' });
    await outbound.sendText('ou_owner', '第二条', { threadTs: 'om_merge_root' });

    // 第一次:被拒后降级成普通回复; 第二次:直接普通回复, 不再重复那次失败的写。
    expect(larkMocks.reply).toHaveBeenCalledTimes(3);
    expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    expect(larkMocks.reply.mock.calls[1]?.[0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply.mock.calls[2]?.[0].data).not.toHaveProperty('reply_in_thread');
    expect(larkMocks.reply.mock.calls[2]?.[0].path).toEqual({ message_id: 'om_merge_root' });
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  it('does not retry onto a replaced account after 230072 (#9313)', async () => {
    larkMocks.reply.mockImplementationOnce(async (payload) => {
      const data = payload.data as { reply_in_thread?: boolean };
      if (data.reply_in_thread) {
        // 第一次在途时账号被替换 — 重试必须被 pin epoch 拦下。
        outbound.unbindClient();
        outbound.bindClient(otherCreds);
        return { code: 230072, msg: 'reply in thread not supported', data: { message_id: '' } };
      }
      return { data: { message_id: 'om_should_not_send' } };
    });

    await expect(
      outbound.sendText('ou_owner', '合并转发内容读取失败', { threadTs: 'om_merge_root' }),
    ).rejects.toThrow(/account was replaced/);
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.create).not.toHaveBeenCalled();
  });

  // 测试价值(#9313 review): 账号在途被替换时,旧账号的 230072 不能写进新账号的
  // 「这个根不支持话题回复」缓存 —— 否则新账号对同一条消息会莫名丢掉
  // reply_in_thread, 话题回复落进群主流。最小失败输入: 旧账号的回复被拒时
  // 账号被换掉, 随后新账号对同一个根出站。
  it('does not let a replaced account poison the new account root cache (#9313)', async () => {
    larkMocks.reply.mockImplementationOnce(async (payload) => {
      const data = payload.data as { reply_in_thread?: boolean };
      if (data.reply_in_thread) {
        outbound.unbindClient();
        outbound.bindClient(otherCreds);
        return { code: 230072, msg: 'reply in thread not supported', data: { message_id: '' } };
      }
      return { data: { message_id: 'om_should_not_send' } };
    });
    larkMocks.reply.mockResolvedValue({ data: { message_id: 'om_new_account_reply' } });

    await expect(
      outbound.sendText('ou_owner', '旧账号的消息', { threadTs: 'om_merge_root' }),
    ).rejects.toThrow(/account was replaced/);

    larkMocks.reply.mockClear();
    await outbound.sendText('ou_owner', '新账号的消息', { threadTs: 'om_merge_root' });

    // 新账号仍按 reply_in_thread 回这个根:旧账号的拒绝结论没进新账号的缓存。
    expect(larkMocks.reply).toHaveBeenCalledTimes(1);
    expect(larkMocks.reply.mock.calls[0]?.[0].data).toEqual(expect.objectContaining({ reply_in_thread: true }));
    expect(larkMocks.create).not.toHaveBeenCalled();
  });
});
