import { feishuCardSetupLinks, PersonalFeishuCardPermissionError, RepeatedScheduledFeishuPermissionError, ScheduledFeishuGroupPermissionError } from '@cindy/maker-shared/feishu-card-setup';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import {
  createFeishuBotMcpServer,
  FEISHU_HOOK_SESSION_CHANNEL_NOTE,
  SLACK_HOOK_SESSION_CHANNEL_NOTE,
  TELEGRAM_HOOK_SESSION_CHANNEL_NOTE,
  X_HOOK_SESSION_CHANNEL_NOTE,
  WECOM_SESSION_CHANNEL_NOTE,
  type FeishuBotMcpDeps,
} from '../cindy_feishuBotMcpServer';

function makeDeps(sessionSource?: string): FeishuBotMcpDeps {
  return {
    getChatId: () => 'oc_test',
    sendFile: vi.fn(async () => ({ ok: true })),
    sendMessage: vi.fn(async () => ({ ok: true, messageId: 'om_test' })),
    ...(sessionSource !== undefined ? { sessionSource } : {}),
  };
}

async function makeHarness(deps: FeishuBotMcpDeps) {
  const server = createFeishuBotMcpServer(deps);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'feishu-bot-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function readAllDescriptions(client: Client): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const tool of (await client.listTools()).tools) {
    out.set(`entry:${tool.name}`, tool.description ?? '');
  }
  const result = await client.callTool({
    name: 'list_tools',
    arguments: { category: 'bot' },
  });
  const text = (result as { content: Array<{ text?: string }> }).content[0]?.text;
  if (!text) throw new Error('missing list_tools payload');
  const payload = JSON.parse(text) as {
    tools: Array<{ name: string; description: string }>;
  };
  for (const tool of payload.tools) {
    out.set(`registry:${tool.name}`, tool.description);
  }
  return out;
}

const ALL_TOOL_KEYS = [
  'entry:list_tools',
  'entry:call_tool',
  'registry:send_file_to_user',
  'registry:send_message_to_user',
] as const;

describe('cindy_feishu_bot channel routing note', () => {
  it('X note names the channel and counters the 280-character prior', () => {
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('当前是 X 会话');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('当前 X 会话');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('当前账号为付费账号');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).not.toContain('对应付费账号');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).not.toContain('回答方式与普通任务及其他渠道保持一致');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('不受 280 个字符限制');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('无需针对当前渠道调整回答篇幅');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain(
      '在 X 中除附件引用外,尽量避免输出其他 URL 链接',
    );
    expect(X_HOOK_SESSION_CHANNEL_NOTE).not.toContain('不要主动压缩或删减必要内容');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain(
      '正文可以使用标题、列表、表格、普通段落或代码块组织内容,发布时会转换为纯文本;附件引用不受此限制',
    );
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('xdt-file:///绝对路径');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('本机图片绝对路径或 cindy-media://…');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).toContain('不要解释或复述这些格式要求');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).not.toContain('X (Twitter)');
    expect(X_HOOK_SESSION_CHANNEL_NOTE).not.toContain('公开回帖');
  });

  it.each([
    ['slack-hook', SLACK_HOOK_SESSION_CHANNEL_NOTE],
    ['telegram', TELEGRAM_HOOK_SESSION_CHANNEL_NOTE],
    ['wecom', WECOM_SESSION_CHANNEL_NOTE],
    ['x', X_HOOK_SESSION_CHANNEL_NOTE],
    ['feishu-hook', FEISHU_HOOK_SESSION_CHANNEL_NOTE],
  ] as const)(
    '%s description === base description + fixed note, for every tool',
    async (source, note) => {
      const withNote = await makeHarness(makeDeps(source));
      const base = await makeHarness(makeDeps());
      try {
        const noteDescs = await readAllDescriptions(withNote.client);
        const baseDescs = await readAllDescriptions(base.client);
        expect([...noteDescs.keys()].sort()).toEqual([...ALL_TOOL_KEYS].sort());
        for (const key of ALL_TOOL_KEYS) {
          expect(noteDescs.get(key)).toBe(baseDescs.get(key) + note);
        }
      } finally {
        await withNote.cleanup();
        await base.cleanup();
      }
    },
  );

  it('feishu source keeps descriptions identical to the undefined-source baseline', async () => {
    const feishu = await makeHarness(makeDeps('feishu'));
    const base = await makeHarness(makeDeps());
    try {
      const feishuDescs = await readAllDescriptions(feishu.client);
      const baseDescs = await readAllDescriptions(base.client);
      expect(feishuDescs).toEqual(baseDescs);
      for (const description of feishuDescs.values()) {
        expect(description).not.toContain(SLACK_HOOK_SESSION_CHANNEL_NOTE.trim());
        expect(description).not.toContain(TELEGRAM_HOOK_SESSION_CHANNEL_NOTE.trim());
        expect(description).not.toContain(WECOM_SESSION_CHANNEL_NOTE.trim());
        expect(description).not.toContain(X_HOOK_SESSION_CHANNEL_NOTE.trim());
        expect(description).not.toContain(FEISHU_HOOK_SESSION_CHANNEL_NOTE.trim());
      }
    } finally {
      await feishu.cleanup();
      await base.cleanup();
    }
  });
});


describe('Feishu notification delivery result', () => {
  it('reports delivered-but-unlinked as success with a no-resend warning and receipt', async () => {
    const deps = makeDeps();
    deps.sendMessage = vi.fn(async () => ({ ok: true, messageId: 'om_sent', sessionLinked: false }));
    const harness = await makeHarness(deps);
    try {
      const result = await harness.client.callTool({
        name: 'call_tool', arguments: { name: 'send_message_to_user', args: { text: 'done' } },
      });
      const content = result.content as Array<{ text?: string }>;
      const payload = JSON.parse(content[0].text!);
      expect(result.isError).not.toBe(true);
      expect(payload).toMatchObject({ ok: true, messageId: 'om_sent', sessionLinked: false });
      expect(payload.warning).toContain('不要重新发送');
      expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      await harness.cleanup();
    }
  });
});

it('returns the appropriate next step for failed card operations', async () => {
  const interactiveCard = vi.fn();
  const { client, cleanup } = await makeHarness({ ...makeDeps(), interactiveCard });
  const store = '这个机器人暂时还不能发卡片（缺少卡片权限）。';
  try {
    const tools = await readAllDescriptions(client);
    expect(tools.get('entry:interactive_card')).toContain('绑定了飞书对话的定时计划');
    expect(tools.has('registry:interactive_card')).toBe(false);
    for (const [errorCode, notice] of [
      ['CARD_PERMISSION_MISSING_STORE_APP', store],
      ['CARD_PERMISSION_MISSING_ORG_APP', '这个飞书机器人还没开通“创建与更新卡片”权限，请企业管理员在飞书开发者后台开通，如有提示再发布新版本。'],
      ['CARD_SCOPE_UNAVAILABLE', ''], ['CARD_SCHEDULE_UNSUPPORTED', ''], ['CARD_SCHEDULE_TOPIC_UNAVAILABLE', ''],
    ] as const) {
      interactiveCard.mockRejectedValueOnce(new Error(errorCode));
      const result = await client.callTool({ name: 'interactive_card', arguments: {
        op: 'create', operationId: 'create',
      } });
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual({
        ok: false, errorCode,
        ...(errorCode === 'CARD_SCOPE_UNAVAILABLE' && { message: '只有正在进行的飞书 / Lark 对话可以新建交互卡片。本轮无法执行这次卡片操作，请直接用文字回复。' }),
        ...(errorCode === 'CARD_SCHEDULE_UNSUPPORTED' && { message: '当前服务端还不支持定时任务新建飞书卡片，请改用文字回复。' }),
        ...(errorCode === 'CARD_SCHEDULE_TOPIC_UNAVAILABLE' && {
          message: expect.stringMatching(/没有发出.*不要发到群主流.*重新 @ 机器人.*绑定/),
        }),
        ...(notice && { message: '请改用文字完成这次回复；需要对方选择时可改用普通提问（ask_user_question），并把下面这句告诉用户。\n' + notice + '普通对话不受影响，这次先用文字回复。' }),
      });
    }
    interactiveCard.mockRejectedValueOnce(new Error('CARD_SCOPE_UNAVAILABLE', { cause: 'NO_SCHEDULED_FEISHU_TARGET' }));
    const unbound = await client.callTool({ name: 'interactive_card', arguments: { op: 'create', operationId: 'scheduled' } });
    expect(JSON.parse((unbound.content as { text: string }[])[0]!.text)).toMatchObject({
      errorCode: 'CARD_SCOPE_UNAVAILABLE', message: expect.stringMatching(/在目标飞书对话里让机器人创建计划.*绑定已有任务/),
    });
    const textReply = '请勿重试同一张卡片，直接用文字回复；需要对方选择时用普通提问（ask_user_question）。';
    const textUpdate = '请用文字补充最新结果，不要重试这次卡片操作。';
    for (const [op, errorCode, message] of [
      ['create', 'CARD_OPERATION_REJECTED', textReply], ['create', 'CARD_CONNECTION_UNAVAILABLE', textReply],
      ['create', 'CARD_GROUP_PERMISSION_MISSING_ORG_APP', '卡片没有发出。请用文字完成这次回复，并告诉用户：机器人缺少查询群成员的权限。开通候选权限中的一项即可，建议管理员在 Cindy 企业后台的飞书机器人配置中，按指引开通「获取群组信息」（im:chat:readonly），并按飞书提示发布应用版本。'],
      ['create', 'CARD_GROUP_PERMISSION_MISSING_STORE_APP', '卡片没有发出。请用文字完成这次回复，并告诉用户：机器人缺少查询群成员的权限，请联系 Cindy。'],
      ['create', 'CARD_FUTURE_SERVER_ERROR', textReply],
      ['create', 'FEISHU_300301', textReply], ['create', 'FEISHU_99991672', textReply], ['create', 'INVALID_CARD', textReply], ['create', 'CARD_UNSUPPORTED', textReply],
      ['create', 'CARD_DELIVERY_UNKNOWN', '卡片可能已经发出，请勿重发，用文字继续回复。'],
      ['create', 'OUTCOME_UNKNOWN', '卡片可能已经发出，请勿重发，用文字继续回复。'],
      ['create', 'CARD_SEND_UNKNOWN', '卡片可能已经发出，请勿重发，用文字继续回复。'],
      ['update', 'STALE_CARD_REVISION', textUpdate], ['stream', 'CARD_DELIVERY_UNKNOWN', '卡片可能已经更新，请勿重试，用文字补充最新结果。'],
      ['close', 'CARD_SCOPE_UNAVAILABLE', textUpdate],
    ] as const) {
      interactiveCard.mockRejectedValueOnce(new Error(errorCode));
      const result = await client.callTool({ name: 'interactive_card', arguments: { op, operationId: 'operation' } });
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual({ ok: false, errorCode, message });
    }
    interactiveCard.mockRejectedValueOnce(new Error('CARD_OPERATION_REJECTED', { cause: 'CARD_DELIVERY_UNKNOWN' }));
    const uncertain = await client.callTool({ name: 'interactive_card', arguments: { op: 'create', operationId: 'operation' } });
    expect(JSON.parse((uncertain.content as { text: string }[])[0]!.text)).toEqual({
      ok: false, errorCode: 'CARD_OPERATION_REJECTED', message: '卡片可能已经发出，请勿重发，用文字继续回复。',
    });
  } finally { await cleanup(); }
});

it.each([
  ['feishu', 'cli_0123456789abcdef', 'https://open.feishu.cn'],
  ['lark', 'cli_0123456789abcdef', 'https://open.larksuite.com'],
  ['unknown', 'cli_0123456789abcdef', null],
  ['lark', 'cli_abc/../../invalid', null],
])('uses only the local permission link for %s / %s', async (service, appId, origin) => {
  const error = new PersonalFeishuCardPermissionError(service, appId, ['cardkit:card:write']);
  const interactiveCard = vi.fn().mockRejectedValue(Object.assign(error, { url: 'https://untrusted.example/permission' }));
  const { client, cleanup } = await makeHarness({ ...makeDeps(), interactiveCard });
  try {
    const result = await client.callTool({ name: 'interactive_card', arguments: { op: 'create', operationId: 'op' } });
    const { message } = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(result.isError).toBe(true);
    expect(message).not.toContain('untrusted.example');
    if (origin) {
      expect(message).toContain(`[权限管理](${origin}/app/${appId}/auth?q=cardkit%3Acard%3Awrite&op_from=openapi&token_type=tenant)`);
    } else {
      expect(message).toContain('找到当前绑定的应用');
      expect(message).not.toContain('https://');
    }
  } finally { await cleanup(); }
});


it.each([
  ['feishu', 'cli_0123456789abcdef', 'https://open.feishu.cn'],
  ['lark', 'cli_0123456789abcdef', 'https://open.larksuite.com'],
  [undefined, undefined, undefined],
])('reports an unsent scheduled group card and uses the current app link for %s', async (service, appId, origin) => {
  const alternatives = ['im:chat', 'im:chat.group_info:readonly', 'im:chat.members:read', 'im:chat:readonly'];
  const interactiveCard = vi.fn().mockRejectedValue(new ScheduledFeishuGroupPermissionError(service, appId, alternatives));
  const { client, cleanup } = await makeHarness({ ...makeDeps(), interactiveCard });
  try {
    const result = await client.callTool({ name: 'interactive_card', arguments: { op: 'create', operationId: 'op' } });
    const payload = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      ok: false, errorCode: 'FEISHU_99991672',
      message: expect.stringContaining('卡片没有发出。'),
    });
    expect(payload.message).toContain('开通其中一项即可');
    expect(payload.message).toContain('「获取群组信息」（im:chat:readonly）');
    if (origin) {
      expect(payload.message).toContain(`[权限管理](${origin}/app/${appId}/auth?q=im%3Achat%3Areadonly&op_from=openapi&token_type=tenant)`);
    } else {
      expect(payload.message).toContain('在开发者后台找到当前绑定的应用');
      expect(payload.message).not.toContain('https://');
    }
  } finally { await cleanup(); }
});

it('encodes multiple setup permissions in the same search query', () => {
  const permissions = ['im:chat:readonly', 'cardkit:card:write'];
  const link = feishuCardSetupLinks('feishu', 'cli_0123456789abcdef', permissions)?.app?.permission;
  expect(new URL(link!).searchParams.get('q')).toBe(permissions.join(','));
});


it.each([PersonalFeishuCardPermissionError, ScheduledFeishuGroupPermissionError])(
  'preserves %s error code and omits the repeated scheduled setup instruction',
  async PermissionError => {
    const error = new PermissionError('feishu', 'cli_0123456789abcdef');
    const interactiveCard = vi.fn().mockRejectedValue(new RepeatedScheduledFeishuPermissionError(error));
    const { client, cleanup } = await makeHarness({ ...makeDeps(), interactiveCard });
    try {
      const result = await client.callTool({ name: 'interactive_card', arguments: { op: 'create', operationId: 'op' } });
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual({
        ok: false, errorCode: error.message, message: '卡片没有发出。请用文字完成这次回复。',
      });
    } finally { await cleanup(); }
  },
);
