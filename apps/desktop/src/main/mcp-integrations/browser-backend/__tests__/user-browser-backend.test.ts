import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import type { BrowserControlRequest } from '@cindy/browser-control-runtime';

import {
  USER_BROWSER_CAPABILITIES,
  USER_BROWSER_DIRECTIONAL_SCROLL_VERSION,
  USER_BROWSER_PARITY_CAPABILITIES,
  UserBrowserBackend,
  extensionSupportsParity,
  userBrowserCapabilities,
  type UserBrowserPageControl,
} from '../user-browser-backend';

type Tab = {
  id: number;
  url: string;
  title?: string;
  active?: boolean;
  redacted?: boolean;
  cindyWindow?: boolean;
};

function fakeControl(
  options: { clients?: string[]; tabs?: Record<string, Tab[]>; version?: string } = {},
) {
  const clients = options.clients ?? ['client-aaaaaaaa'];
  const tabs = options.tabs ?? {
    [clients[0]]: [{ id: 7, url: 'https://example.test/a', title: 'A', active: true }],
  };
  const jobs: Array<[string, Record<string, unknown>]> = [];
  const responses = new Map<
    string,
    (payload: Record<string, unknown>) => Record<string, unknown>
  >();
  const bridge = {
    connectedClients: () =>
      clients.map((id) => ({
        id,
        browser: 'chrome',
        version: options.version ?? '0.4.23',
        protocolVersion: '0.4.13',
        connected: true,
      })),
    status: async () => ({
      ok: true,
      port: 18810,
      extension_ids: ['a'.repeat(32)],
      pending: 0,
      clients: clients.map((id) => ({
        id,
        browser: 'chrome',
        version: options.version ?? '0.4.23',
        protocolVersion: '0.4.13',
        connected: true,
      })),
    }),
    act: vi.fn(async (action: string, payload: Record<string, unknown>, _options?: { taskId?: string }) => {
      jobs.push([action, payload]);
      const scripted = responses.get(action);
      if (scripted) return scripted(payload);
      if (action === 'tabs') return { ok: true, tabs: tabs[payload.browser as string] ?? [] };
      if (action === 'navigate') return { ok: true, url: payload.url };
      return { ok: true, url: payload.url, execution: 'executed', note: 'dispatched' };
    }),
  };
  const control: UserBrowserPageControl = {
    bridge: bridge as unknown as UserBrowserPageControl['bridge'],
    ghostId: 'my-browser',
    instanceId: 'my-browser',
    pluginName: 'Cindy Chrome',
  };
  return { control, jobs, responses, tabs };
}

function backend(
  control: UserBrowserPageControl | null,
  resolveUploadRoots?: (sessionId: string) => Promise<string[]>,
) {
  return new UserBrowserBackend({
    getPageControl: () => control,
    ...(resolveUploadRoots ? { resolveUploadRoots } : {}),
    reconnectWaitMs: 0,
    logger: { info: vi.fn(), warn: vi.fn() },
  });
}

const call = (b: UserBrowserBackend, req: Record<string, unknown>) =>
  b.call(req as unknown as BrowserControlRequest);

describe('UserBrowserBackend · 就绪与连接', () => {
  it.each(['plugin-updating', 'plugin-selection-required'] as const)('status preserves %s from the plugin slot', async reason => {
    const b = new UserBrowserBackend({ getPageControl: () => null, getUnavailableReason: () => reason,
      logger: { info: vi.fn(), warn: vi.fn() } });
    expect(await call(b, { action: 'status' })).toMatchObject({ data: { configured: false, reason } });
  });

  it('没有页面控制插件时 status 如实报告,动作按未配置拒绝', async () => {
    const b = backend(null);
    expect(await call(b, { action: 'status' })).toMatchObject({
      ok: true,
      data: { ready: false, configured: false, backend: 'user-browser' },
    });
    expect(await call(b, { action: 'tabs' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_NOT_CONFIGURED',
    });
  });

  it('扩展未连接时 status 未就绪、start 失败;已连接时列出连接与能力表', async () => {
    const none = fakeControl({ clients: [] });
    const b = backend(none.control);
    expect(await call(b, { action: 'status' })).toMatchObject({
      ok: true,
      data: { ready: false, configured: true, connected: false },
    });
    expect(await call(b, { action: 'start' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    const one = fakeControl();
    const ready = backend(one.control);
    expect(await call(ready, { action: 'status' })).toMatchObject({
      ok: true,
      data: {
        ready: true,
        connected: true,
        plugin: 'my-browser',
        capabilities: { evaluate: false, screenshot: false },
      },
    });
    expect(await call(ready, { action: 'doctor' })).toMatchObject({
      ok: true,
      data: { port: 18810 },
    });
    expect(await call(ready, { action: 'start', proxyServer: 'http://proxy' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
    expect(await call(ready, { action: 'profiles' })).toMatchObject({
      ok: true,
      data: { profiles: [{ id: 'client-aaaaaaaa', browser: 'chrome' }] },
    });
  });

  it('多条连接且未指定 profile 时拒绝,不猜账号;profile 前缀可定位连接', async () => {
    const two = fakeControl({
      clients: ['client-aaaaaaaa', 'client-bbbbbbbb'],
      tabs: { 'client-bbbbbbbb': [{ id: 1, url: 'https://b.test/' }] },
    });
    const b = backend(two.control);
    expect(await call(b, { action: 'open', url: 'https://b.test/' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
    expect(
      await call(b, { action: 'open', url: 'https://b.test/', profile: 'client-bbbb' }),
    ).toMatchObject({ ok: true, data: { browser: 'client-bbbbbbbb', url: 'https://b.test/' } });
  });
});

describe('UserBrowserBackend · 标签页与寻址', () => {
  it.each([
    ['EXTENSION_TIMEOUT', 'unknown'],
    ['BROWSER_TIMEOUT', 'not_executed'],
  ])(
    'tabs reports a single-page route on %s and keeps the original error',
    async (error, execution) => {
      const fake = fakeControl({ version: '0.4.70' });
      fake.responses.set('tabs', () => ({ ok: false, error, message: 'Timed out.', execution }));

      const result = await call(backend(fake.control), { action: 'tabs' });

      expect(result).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
        data: { error, execution },
        message: expect.stringContaining(`${error}:Timed out.`),
      });
      expect(result.message).toMatch(/read.*url.*open.*targetId/);
    },
  );

  it('tabs advises updating extensions whose single-page commands still depend on tabs', async () => {
    const fake = fakeControl({ version: '0.4.42' });
    fake.responses.set('tabs', () => ({ ok: false, error: 'EXTENSION_TIMEOUT' }));

    const result = await call(backend(fake.control), { action: 'tabs' });

    expect(result.message).toMatch(/更新.*Cindy.*扩展.*重试 tabs/);
    expect(result.message).not.toMatch(/read|open/);
  });

  it('tabs 标出页签归属:Cindy 窗口里的是 cindy,其余是用户自己的', async () => {
    const fake = fakeControl({
      version: '0.4.43',
      tabs: {
        'client-aaaaaaaa': [
          { id: 7, url: 'https://chat.example.test/', title: 'Chat', active: true },
          { id: 8, url: 'https://chat.example.test/billing', title: 'Billing', cindyWindow: true },
        ],
      },
    });
    const listed = await call(backend(fake.control), { action: 'tabs' });
    expect((listed.data as { tabs: Array<Record<string, unknown>> }).tabs).toMatchObject([
      { url: 'https://chat.example.test/', owner: 'user' },
      { url: 'https://chat.example.test/billing', owner: 'cindy' },
    ]);
    expect((listed.data as { note: string }).note).toContain('owner:"user"');
  });

  it('tabs 映射稳定 targetId 与别名,保留被打码行;open 返回可用 targetId 并记住 label', async () => {
    const fake = fakeControl({
      tabs: {
        'client-aaaaaaaa': [
          { id: 7, url: 'https://example.test/a', title: 'A', active: true },
          { id: 9, url: '', redacted: true },
        ],
      },
    });
    const b = backend(fake.control);
    const listed = await call(b, { action: 'tabs' });
    expect(listed.ok).toBe(true);
    const tabs = (listed.data as { tabs: Array<Record<string, unknown>> }).tabs;
    expect(tabs[0]).toMatchObject({
      targetId: 'client-a:7',
      suggestedTargetId: 't1',
      tabId: 't1',
      url: 'https://example.test/a',
      title: 'A',
      active: true,
    });
    expect(tabs[1]).toMatchObject({ targetId: 'client-a:9', redacted: true });
    expect(tabs[0]).not.toHaveProperty('owner');
    fake.tabs['client-aaaaaaaa'].push({ id: 11, url: 'https://example.test/b', title: 'B' });
    const opened = await call(b, {
      action: 'open',
      url: 'https://example.test/b',
      label: 'checkout',
    });
    expect(opened).toMatchObject({
      ok: true,
      data: {
        targetId: 'client-a:11',
        suggestedTargetId: 'checkout',
        label: 'checkout',
        url: 'https://example.test/b',
      },
    });
    expect(fake.jobs.find(([action]) => action === 'navigate')?.[1]).toMatchObject({
      url: 'https://example.test/b',
      browser: 'client-aaaaaaaa',
    });
    fake.tabs['client-aaaaaaaa'].push({ id: 12, url: 'https://example.test/c' });
    const navigated = await call(b, {
      action: 'navigate',
      targetId: 'checkout',
      url: 'https://example.test/c',
    });
    expect(navigated).toMatchObject({
      ok: true,
      data: { targetId: 'client-a:12', replacedTargetId: 'client-a:11' },
    });
  });

  it('标签页在两次调用之间跳转时报 PAGE_CHANGED 并刷新记录;关闭后提示重新选择', async () => {
    const fake = fakeControl();
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    fake.tabs['client-aaaaaaaa'][0].url = 'https://example.test/moved';
    const changed = await call(b, { action: 'snapshot', targetId: 't1' });
    expect(changed).toMatchObject({
      ok: false,
      data: { error: 'PAGE_CHANGED', url: 'https://example.test/moved' },
    });
    expect(fake.jobs.some(([action]) => action === 'snapshot')).toBe(false);
    fake.tabs['client-aaaaaaaa'] = [];
    expect(await call(b, { action: 'snapshot', targetId: 't1' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('已关闭'),
    });
    expect(await call(b, { action: 'snapshot', targetId: 'unknown' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
  });
});

describe('UserBrowserBackend · 读取与动作', () => {
  it('snapshot 把扩展的元素行转成 ref 表与可读快照', async () => {
    const fake = fakeControl();
    const ref = 'c'.repeat(32);
    fake.responses.set('snapshot', (payload) => ({
      ok: true,
      url: payload.url,
      title: 'A',
      text: 'Hello page',
      elements: `[${ref}] button Submit\n[${'d'.repeat(32)}] a`,
      truncated: false,
    }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const snap = await call(b, {
      action: 'snapshot',
      targetId: 'client-a:7',
      selector: 'main',
      maxChars: 512,
    });
    expect(snap).toMatchObject({
      ok: true,
      data: {
        format: 'ai',
        targetId: 'client-a:7',
        url: 'https://example.test/a',
        stats: { refs: 2 },
        untrusted_content: true,
      },
    });
    const snapshot = (snap.data as { snapshot: string }).snapshot;
    expect(snapshot).toContain('# A');
    expect(snapshot).toContain('Hello page');
    expect(snapshot).toContain(`- button "Submit" [ref=${ref}]`);
    expect(fake.jobs.at(-1)).toEqual([
      'snapshot',
      {
        url: 'https://example.test/a',
        browser: 'client-aaaaaaaa',
        maxChars: 512,
        selector: 'main',
      },
    ]);
    expect(snap.data).not.toHaveProperty('refs');
    fake.responses.set('snapshot', () => ({ ok: true, title: 'A', text: 'x'.repeat(5000), elements: `[${ref}] button Submit` }));
    const bounded = await call(b, { action: 'snapshot', targetId: 'client-a:7', maxChars: 600 });
    expect((bounded.data as { snapshot: string }).snapshot.length).toBeLessThanOrEqual(600);
    expect(bounded.data).toMatchObject({ truncated: true });
    expect((bounded.data as { snapshot: string }).snapshot).toContain(`[ref=${ref}]`);
    const interactive = await call(b, { action: 'snapshot', targetId: 'client-a:7', interactive: true });
    expect((interactive.data as { snapshot: string }).snapshot).not.toContain('xxxx');
  });

  it('click / type / press / select / wait 翻译成扩展作业;不支持的 kind 明确拒绝', async () => {
    const fake = fakeControl();
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const base = { url: 'https://example.test/a', browser: 'client-aaaaaaaa' };
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'click', ref: 'r1' } }),
    ).toMatchObject({ ok: true, data: { kind: 'click', execution: 'executed' } });
    expect(fake.jobs.at(-1)).toEqual(['click', { ...base, ref: 'r1' }]);
    await call(b, {
      action: 'act',
      request: { kind: 'fill', targetId: 't1', selector: 'input', text: 'hi', submit: true },
    });
    expect(fake.jobs.at(-1)).toEqual([
      'type',
      { ...base, selector: 'input', text: 'hi', submit: true },
    ]);
    await call(b, { action: 'act', targetId: 't1', request: { kind: 'press', key: 'Enter' } });
    expect(fake.jobs.at(-1)).toEqual(['press', { ...base, key: 'Enter' }]);
    await call(b, {
      action: 'act',
      targetId: 't1',
      request: { kind: 'select', selector: 'select', values: ['x'] },
    });
    expect(fake.jobs.at(-1)).toEqual(['select', { ...base, selector: 'select', values: ['x'] }]);
    await call(b, {
      action: 'act',
      targetId: 't1',
      request: { kind: 'wait', selector: '.ready', timeoutMs: 5000 },
    });
    expect(fake.jobs.at(-1)).toEqual([
      'text',
      { ...base, selector: '.ready', waitFor: '.ready', waitMs: 5000, maxChars: 256 },
    ]);
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', timeMs: 1 } }),
    ).toMatchObject({ ok: true, data: { kind: 'wait', waitedMs: 1 } });
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', selector: '.ready', timeMs: 500 } }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('组合') });
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', selector: '.ready', text: '完成' } }),
    ).toMatchObject({ ok: false });
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', loadState: 'networkidle' } }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('networkidle') });
    fake.responses.set('tabs', () => ({ ok: true, tabs: [{ id: 7, url: 'https://example.test/a', status: 'complete' }] }));
    const navigatesBefore = fake.jobs.filter(([name]) => name === 'navigate').length;
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', loadState: 'load' } }),
    ).toMatchObject({ ok: true, data: { kind: 'wait', loadState: 'load' } });
    expect(fake.jobs.filter(([name]) => name === 'navigate').length).toBe(navigatesBefore);
    for (const request of [
      { kind: 'click', ref: 'r1', doubleClick: true },
      { kind: 'drag', startRef: 'a', endRef: 'b' },
      { kind: 'evaluate', fn: '() => 1' },
      { kind: 'wait', fn: '() => true' },
      { kind: 'click', query: { role: 'button' } },
    ]) {
      expect(await call(b, { action: 'act', targetId: 't1', request })).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
        message: expect.stringContaining('专用浏览器'),
      });
    }
    for (const action of [
      'screenshot',
      'pdf',
      'console',
      'upload',
      'dialog',
      'requests',
      'responseBody',
      'focus',
      'close',
      'recipeCommand',
    ]) {
      expect(await call(b, { action, targetId: 't1' })).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
      });
    }
    expect(
      fake.jobs.filter(
        ([action]) => !['tabs', 'click', 'type', 'press', 'select', 'text'].includes(action),
      ),
    ).toEqual([]);
  });

  it('声明式读取走扩展 extract:字段映射、结果包装;登录墙检测如实报告不可用', async () => {
    const fake = fakeControl();
    fake.responses.set('extract', (payload) => ({
      ok: true,
      url: payload.url,
      count: 1,
      records: [{ title: 'T', link: 'https://example.test/x' }],
      truncated: false,
    }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const extracted = await call(b, {
      action: 'act',
      targetId: 't1',
      request: {
        kind: 'evaluate',
        fn: 'ignored',
        domRead: {
          kind: 'extract',
          extract: {
            from: '.row',
            multiple: true,
            limit: 5,
            fields: { title: 'h3', link: { selector: 'a', type: 'href' }, self: { attr: 'title' } },
          },
        },
      },
    });
    expect(extracted).toMatchObject({
      ok: true,
      data: { result: { ok: true, count: 1, records: [{ title: 'T' }] }, untrusted_content: true },
    });
    expect(fake.jobs.at(-1)).toEqual([
      'extract',
      {
        url: 'https://example.test/a',
        browser: 'client-aaaaaaaa',
        fields: {
          title: 'h3',
          link: { selector: 'a', attr: 'href' },
          self: { selector: ':self', attr: 'title' },
        },
        from: '.row',
        multiple: true,
        limit: 5,
        maxChars: 6000,
      },
    ]);
    await call(b, {
      action: 'act',
      targetId: 't1',
      request: {
        kind: 'evaluate',
        fn: 'ignored',
        domRead: {
          kind: 'extract',
          extract: { fields: { page: 'body', self: { selector: ':scope' }, rows: 'tr' } },
        },
      },
    });
    expect(fake.jobs.at(-1)?.[1]).toMatchObject({
      fields: { page: ':self', self: { selector: ':self' }, rows: 'tr' },
    });
    expect(fake.jobs.at(-1)?.[1]).not.toHaveProperty('from');
    await call(b, {
      action: 'act',
      targetId: 't1',
      request: {
        kind: 'evaluate',
        fn: 'ignored',
        domRead: { kind: 'extract', extract: { from: 'main', fields: { text: {} } } },
      },
    });
    expect(fake.jobs.at(-1)?.[1]).toMatchObject({
      selector: 'main',
      fields: { text: { selector: ':self' } },
    });
    expect(fake.jobs.at(-1)?.[1]).not.toHaveProperty('from');
    expect(
      await call(b, {
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'evaluate',
          fn: 'x',
          domRead: { kind: 'extract', extract: { fields: { body: { type: 'html' } } } },
        },
      }),
    ).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST' });
    const wall = await call(b, {
      action: 'act',
      targetId: 't1',
      request: { kind: 'evaluate', fn: 'x', domRead: { kind: 'login-wall' } },
    });
    expect(wall).toMatchObject({
      ok: true,
      data: { result: { password: false, code: false, unavailable: true } },
    });
    const before = fake.jobs.length;
    fake.responses.set('extract', () => ({ ok: true, record: { text: 'Shown   \n\n\n\ntext on the page' } }));
    expect(
      await call(b, {
        action: 'act',
        targetId: 't1',
        request: { kind: 'evaluate', fn: 'x', domRead: { kind: 'text', text: { selector: 'main', offset: 7, maxChars: 4 } } },
      }),
    ).toMatchObject({
      ok: true,
      data: { result: { ok: true, readyState: 'complete', found: true, length: 23, text: 'text' } },
    });
    expect(fake.jobs.slice(before).map(([action]) => action)).not.toContain('evaluate');
    expect(fake.jobs.at(-1)).toMatchObject(['extract', { selector: 'main', fields: { text: { selector: ':self' } }, maxChars: 30000 }]);
    fake.responses.delete('extract');
    expect(
      fake.jobs.filter(
        ([action, payload]) =>
          action === 'extract' && (payload.fields as Record<string, unknown>).password,
      ),
    ).toEqual([]);
  });

  it('能力表按扩展版本给出:0.4.43 起完整,旧版只有基础能力', () => {
    expect(extensionSupportsParity('0.4.43')).toBe(true);
    expect(extensionSupportsParity('0.5.0')).toBe(true);
    expect(extensionSupportsParity('0.4.42')).toBe(false);
    expect(extensionSupportsParity(null)).toBe(false);
    expect(userBrowserCapabilities(fakeControl().control)).toBe(USER_BROWSER_CAPABILITIES);
    expect(userBrowserCapabilities(fakeControl({ version: '0.4.43' }).control)).toBe(
      USER_BROWSER_PARITY_CAPABILITIES,
    );
    expect(userBrowserCapabilities(null)).toBe(USER_BROWSER_PARITY_CAPABILITIES);
    expect(userBrowserCapabilities(fakeControl({ clients: [] }).control)).toBe(
      USER_BROWSER_PARITY_CAPABILITIES,
    );
  });

  it('新版扩展:open 开到后台窗口并按 tabId 寻址,不再逐次列标签页', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    fake.responses.set('open', (payload) => ({
      ok: true,
      tabId: 42,
      window: 500,
      url: payload.url,
      title: 'New',
    }));
    const b = backend(fake.control);
    const opened = await call(b, { action: 'open', url: 'https://example.test/new', label: 'n' });
    expect(opened).toMatchObject({ ok: true, data: { suggestedTargetId: 'n', title: 'New' } });
    expect(fake.jobs.at(-1)).toEqual([
      'open',
      { url: 'https://example.test/new', browser: 'client-aaaaaaaa' },
    ]);
    await call(b, { action: 'act', targetId: 'n', request: { kind: 'click', ref: 'r1' } });
    expect(fake.jobs.at(-1)).toEqual([
      'click',
      { url: 'https://example.test/new', browser: 'client-aaaaaaaa', tabId: 42, ref: 'r1' },
    ]);
    await call(b, { action: 'navigate', targetId: 'n', url: 'https://example.test/next' });
    expect(fake.jobs.at(-1)).toEqual([
      'navigate',
      { url: 'https://example.test/next', browser: 'client-aaaaaaaa', tabId: 42 },
    ]);
    expect(fake.jobs.filter(([action]) => action === 'tabs')).toEqual([]);
  });

  it('新版扩展:截图、控制台、网络、弹窗、切换与关闭映射成标签页作业', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    fake.responses.set('screenshot', () => ({
      ok: true,
      tabId: 7,
      mimeType: 'image/png',
      data: 'iVBORw0KGgo=',
      bytes: 8,
      note: 'Only the visible area was captured.',
    }));
    fake.responses.set('console', () => ({ ok: true, messages: [{ level: 'log', text: 'x' }] }));
    fake.responses.set('requests', () => ({ ok: true, requests: [{ url: 'https://example.test/api' }] }));
    fake.responses.set('responseBody', () => ({ ok: true, response: { status: 200, body: '{}' } }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const base = { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7 };
    expect(await call(b, { action: 'screenshot', targetId: 't1', fullPage: true })).toMatchObject({
      ok: true,
      data: { mimeType: 'image/png', data: 'iVBORw0KGgo=', note: expect.stringContaining('visible area') },
    });
    expect(fake.jobs.at(-1)).toEqual(['screenshot', { ...base, type: 'png', fullPage: true }]);
    expect(await call(b, { action: 'console', targetId: 't1' })).toMatchObject({
      data: { messages: [{ level: 'log', text: 'x' }] },
    });
    await call(b, { action: 'requests', targetId: 't1', filter: 'api', clear: true });
    expect(fake.jobs.at(-1)).toEqual(['requests', { ...base, filter: 'api', clear: true }]);
    expect(
      await call(b, { action: 'responseBody', targetId: 't1', url: 'https://example.test/api' }),
    ).toMatchObject({ data: { response: { status: 200 } } });
    expect(fake.jobs.at(-1)).toEqual([
      'responseBody',
      { ...base, requestUrl: 'https://example.test/api' },
    ]);
    await call(b, { action: 'dialog', targetId: 't1', accept: true, promptText: 'y' });
    expect(fake.jobs.at(-1)).toEqual(['dialog', { ...base, accept: true, promptText: 'y' }]);
    await call(b, { action: 'focus', targetId: 't1' });
    expect(fake.jobs.at(-1)).toEqual(['focus', base]);
    expect(await call(b, { action: 'close', targetId: 't1' })).toMatchObject({ ok: true });
    expect(await call(b, { action: 'snapshot', targetId: 't1' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('未知 targetId'),
    });
    expect(await call(b, { action: 'pdf', targetId: 't1' })).toMatchObject({ ok: false });
  });

  it('新版扩展:脚本、坐标、拖拽、调整大小、双击与等待都交给扩展', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    let polls = 0;
    fake.responses.set('evaluate', (payload) =>
      payload.fn === '() => ready'
        ? { ok: true, result: ++polls >= 2 }
        : { ok: true, result: { title: 'A' } },
    );
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const base = { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7 };
    const act = (request: Record<string, unknown>) =>
      call(b, { action: 'act', targetId: 't1', request });
    expect(await act({ kind: 'evaluate', fn: '() => ({title: document.title})' })).toMatchObject({
      ok: true,
      data: { result: { title: 'A' } },
    });
    await act({ kind: 'clickCoords', x: 10, y: 20, button: 'right' });
    expect(fake.jobs.at(-1)).toEqual(['clickCoords', { ...base, x: 10, y: 20, button: 'right' }]);
    await act({ kind: 'clickCoords', ref: 'r2' });
    expect(fake.jobs.at(-1)).toEqual(['clickCoords', { ...base, ref: 'r2' }]);
    await act({ kind: 'clickCoords', selector: '#menu' });
    expect(fake.jobs.at(-1)).toEqual(['clickCoords', { ...base, selector: '#menu' }]);
    await act({ kind: 'click', ref: 'r1', doubleClick: true, modifiers: ['Shift'] });
    expect(fake.jobs.at(-1)).toEqual([
      'clickCoords',
      { ...base, ref: 'r1', doubleClick: true, modifiers: ['Shift'] },
    ]);
    await act({ kind: 'drag', startRef: 'a', endRef: 'b' });
    expect(fake.jobs.at(-1)).toEqual(['drag', { ...base, startRef: 'a', endRef: 'b' }]);
    await act({ kind: 'resize', width: 800, height: 600 });
    expect(fake.jobs.at(-1)).toEqual(['resize', { ...base, width: 800, height: 600 }]);
    await act({ kind: 'wait', textGone: 'Loading', url: '/done', timeoutMs: 5000 });
    expect(fake.jobs.at(-1)).toEqual([
      'wait',
      { ...base, textGone: 'Loading', urlIncludes: '/done', timeoutMs: 5000 },
    ]);
    expect(await act({ kind: 'wait', fn: '() => ready', timeoutMs: 5000 })).toMatchObject({
      ok: true,
      data: { kind: 'wait', result: true },
    });
    expect(polls).toBe(2);
    expect(await act({ kind: 'evaluate', domRead: { kind: 'login-wall' } })).toMatchObject({
      ok: true,
    });
    expect(fake.jobs.at(-1)?.[0]).toBe('evaluate');
    expect(
      await act({ kind: 'evaluate', fn: 'ignored', domRead: { kind: 'text', text: { maxChars: 50 } } }),
    ).toMatchObject({ ok: true });
    expect(fake.jobs.at(-1)?.[0]).toBe('evaluate');
    expect(String(fake.jobs.at(-1)?.[1].fn)).toContain('innerText');
    expect(String(fake.jobs.at(-1)?.[1].fn)).not.toContain('ignored');
    fake.responses.set('evaluate', () => ({ ok: false, error: 'EVAL_BLOCKED_BY_PAGE', execution: 'not_executed' }));
    fake.responses.set('extract', () => ({ ok: true, record: { text: 'Visible text' } }));
    expect(
      await act({ kind: 'evaluate', fn: 'ignored', domRead: { kind: 'text', text: { maxChars: 7 } } }),
    ).toMatchObject({ ok: true, data: { result: { ok: true, found: true, length: 12, text: 'Visible' } } });
    expect(fake.jobs.slice(-2).map(([action]) => action)).toEqual(['evaluate', 'extract']);
    fake.responses.delete('evaluate');
    fake.responses.delete('extract');
    fake.responses.set('evaluate', () => ({ ok: false, error: 'EVAL_BLOCKED_BY_PAGE', execution: 'not_executed' }));
    fake.responses.set('extract', () => ({ ok: true, truncated: true, record: { text: 'y'.repeat(4000) } }));
    expect(
      await act({ kind: 'evaluate', fn: 'ignored', domRead: { kind: 'text', text: { maxChars: 20000 } } }),
    ).toMatchObject({ ok: true, data: { result: { ok: true, length: 4000, capped: true } } });
    fake.responses.delete('evaluate');
    fake.responses.delete('extract');
  });

  it('旧版扩展只接受默认的整页下滚,其余滚动明确拒绝且不下发', async () => {
    const fake = fakeControl({ version: '0.4.75' });
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const base = { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7 };
    const act = (request: Record<string, unknown>) =>
      call(b, { action: 'act', targetId: 't1', request });

    expect(await act({ kind: 'scroll' })).toMatchObject({ ok: true, data: { direction: 'down', deltaX: 0, deltaY: 600 } });
    expect(fake.jobs.at(-1)).toEqual([
      'scroll',
      { ...base, direction: 'down', pixels: 600, deltaX: 0, deltaY: 600 },
    ]);
    const sent = fake.jobs.length;
    for (const request of [
      { kind: 'scroll', direction: 'up', pixels: 800 },
      { kind: 'scroll', deltaY: 1200 },
      { kind: 'scroll', selector: '#feed' },
      { kind: 'scroll', ref: 'r4' },
    ]) {
      expect(await act(request)).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
        message: expect.stringContaining(USER_BROWSER_DIRECTIONAL_SCROLL_VERSION),
      });
    }
    expect(fake.jobs).toHaveLength(sent);
  });

  it('新版扩展按方向、距离与区域滚动,并带回扩展报告的位置与目标', async () => {
    const fake = fakeControl({ version: USER_BROWSER_DIRECTIONAL_SCROLL_VERSION });
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const base = { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7 };
    const act = (request: Record<string, unknown>) =>
      call(b, { action: 'act', targetId: 't1', request });

    await act({ kind: 'scroll', direction: 'up', pixels: 300, selector: '#feed' });
    expect(fake.jobs.at(-1)).toEqual([
      'scroll',
      { ...base, selector: '#feed', direction: 'up', pixels: 300, deltaX: 0, deltaY: -300 },
    ]);

    const position = { x: 40, y: 0, maxX: 40, maxY: 0, movedX: 40, movedY: 0, atTop: true, atBottom: true, atLeft: false, atRight: true };
    fake.responses.set('scroll', () => ({
      ok: true, execution: 'executed', kind: 'scroll', target: 'element', scroll: { ...position, href: 'https://private.test' },
    }));
    const reported = await act({ kind: 'scroll', ref: 'r4', deltaX: 40, deltaY: 0 });
    expect(fake.jobs.at(-1)).toEqual([
      'scroll',
      { ...base, ref: 'r4', direction: 'right', pixels: 40, deltaX: 40, deltaY: 0 },
    ]);
    expect(reported).toMatchObject({ ok: true, data: { scrolled: true, target: 'element', scroll: position } });
    expect((reported.data as { scroll: Record<string, unknown> }).scroll).not.toHaveProperty('href');

    fake.responses.set('scroll', () => ({ ok: true, execution: 'executed', target: 'page', scroll: { ...position, movedX: 0, movedY: 0 } }));
    expect(await act({ kind: 'scroll', direction: 'down', pixels: 1200 })).toMatchObject({
      ok: true,
      data: { scrolled: false, target: 'page', scroll: { atBottom: true } },
    });

    fake.responses.set('scroll', () => ({
      ok: false, error: 'CHROME_OPERATION_FAILED', cause: 'TAB_OR_WINDOW_GONE', message: 'the tab is gone',
    }));
    expect(await act({ kind: 'scroll' })).toMatchObject({
      ok: false,
      data: { error: 'CHROME_OPERATION_FAILED', cause: 'TAB_OR_WINDOW_GONE' },
    });
    fake.responses.set('scroll', () => ({ ok: false, error: 'CHROME_OPERATION_FAILED', cause: 'No tab with id: 7 at https://private.test' }));
    expect((await act({ kind: 'scroll' })).data).not.toHaveProperty('cause');
    fake.responses.delete('scroll');

    expect(await act({ kind: 'scroll', query: { role: 'list' } })).toMatchObject({ ok: false });
  });

  it('「我的浏览器」文字读取遵守 timeoutMs:页面无响应时按失败返回,两条路径共用剩余时间', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const act = (request: Record<string, unknown>) => call(b, { action: 'act', targetId: 't1', request });
    const hang = () => new Promise(() => {}) as never;
    fake.responses.set('evaluate', hang);
    const started = Date.now();
    expect(
      await act({ kind: 'evaluate', fn: 'x', timeoutMs: 150, domRead: { kind: 'text', text: {} } }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('BROWSER_TIMEOUT') });
    expect(Date.now() - started).toBeLessThan(3000);
    fake.responses.set('evaluate', () => ({ ok: false, error: 'EVAL_BLOCKED_BY_PAGE', execution: 'not_executed' }));
    fake.responses.set('extract', hang);
    const second = Date.now();
    expect(
      await act({ kind: 'evaluate', fn: 'x', timeoutMs: 150, domRead: { kind: 'text', text: {} } }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('BROWSER_TIMEOUT') });
    expect(Date.now() - second).toBeLessThan(3000);
  });

  it('新版扩展:上传只读会话允许目录里的文件,并以字节交给扩展', async () => {
    const os = await import('node:os');
    const fsp = await import('node:fs/promises');
    const pathMod = await import('node:path');
    const root = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'cindy-upload-'));
    try {
      const file = pathMod.join(root, 'a.png');
      await fsp.writeFile(file, Buffer.from([1, 2, 3]));
      const fake = fakeControl({ version: '0.4.43' });
      fake.responses.set('upload', () => ({ ok: true, files: [{ name: 'a.png', size: 3 }] }));
      const b = backend(fake.control, async () => [root]);
      await call(b, { action: 'tabs' });
      expect(
        await call(b, {
          action: 'upload',
          targetId: 't1',
          paths: [file],
          inputRef: 'r9',
          __mcpSessionId: 's1',
        }),
      ).toMatchObject({ ok: true, data: { files: [{ name: 'a.png', size: 3 }] } });
      expect(fake.jobs.at(-1)?.[1]).toMatchObject({
        tabId: 7,
        ref: 'r9',
        files: [{ name: 'a.png', data: 'AQID', mimeType: 'image/png' }],
      });
      const big = pathMod.join(root, 'big.bin');
      const bigBytes = Buffer.alloc(9_000_000, 7);
      await fsp.writeFile(big, '');
      await fsp.truncate(big, 31_000_000);
      const jobsBefore = fake.jobs.length;
      expect(
        await call(b, { action: 'upload', targetId: 't1', paths: [big], __mcpSessionId: 's1' }),
      ).toMatchObject({ ok: false, message: expect.stringContaining('30 MB') });
      expect(fake.jobs.length).toBe(jobsBefore);
      await fsp.writeFile(big, bigBytes);
      await fsp.appendFile(big, Buffer.alloc(22_000_000, 8));
      const newer = fakeControl({ version: '0.4.61' });
      newer.responses.set('upload', (payload) =>
        payload.op === 'finish' ? { ok: true, files: [{ name: 'big.bin', size: 31_000_000 }] } : { ok: true });
      const nb = backend(newer.control, async () => [root]);
      await call(nb, { action: 'tabs' });
      expect(await call(nb, { action: 'upload', targetId: 't1', paths: [big], inputRef: 'r9', __mcpSessionId: 's1' })).toMatchObject({
        ok: true,
        data: { files: [{ name: 'big.bin', size: 31_000_000 }] },
      });
      const steps = newer.jobs.filter(([kind]) => kind === 'upload').map(([, payload]) => payload);
      expect(steps[0]).toMatchObject({ op: 'begin', ref: 'r9', chunkFiles: [{ name: 'big.bin' }] });
      expect(steps.at(-1)).toMatchObject({ op: 'finish' });
      const pieces = steps.filter((step) => step.op === 'chunk');
      expect(pieces.length).toBe(8);
      expect(new Set(steps.map((step) => step.transfer)).size).toBe(1);
      expect(steps.some((step) => 'paths' in step)).toBe(false);
      const rebuilt = Buffer.concat(pieces.map((step) => Buffer.from(step.data as string, 'base64')));
      expect(rebuilt.length).toBe(31_000_000);
      expect(rebuilt.equals(await fsp.readFile(big))).toBe(true);
      await call(nb, { action: 'upload', targetId: 't1', paths: [file], __mcpSessionId: 's1' });
      expect(newer.jobs.at(-1)?.[1]).toMatchObject({ files: [{ name: 'a.png', data: 'AQID' }] });
      expect(newer.jobs.at(-1)?.[1]).not.toHaveProperty('paths');
      const failing = fakeControl({ version: '0.4.61' });
      failing.responses.set('upload', (payload) =>
        payload.op === 'chunk' ? { ok: false, error: 'UPLOAD_EXPIRED', message: 'page changed' } : { ok: true });
      const fb = backend(failing.control, async () => [root]);
      await call(fb, { action: 'tabs' });
      expect(await call(fb, { action: 'upload', targetId: 't1', paths: [big], __mcpSessionId: 's1' })).toMatchObject({
        ok: false,
        message: expect.stringContaining('UPLOAD_EXPIRED'),
      });
      await vi.waitFor(() => expect(failing.jobs.at(-1)?.[1]).toMatchObject({ op: 'abort' }));
      expect(failing.jobs.some(([, payload]) => payload.op === 'finish')).toBe(false);
      const allowed = pathMod.join(root, 'allowed');
      await fsp.mkdir(allowed);
      const restricted = backend(fake.control, async () => [allowed]);
      await call(restricted, { action: 'tabs' });
      const count = fake.jobs.length;
      const denied = await call(restricted, {
        action: 'upload', targetId: 't1', paths: [file], __mcpSessionId: 's1',
      });
      expect(denied).toMatchObject({
        ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST', data: { error: 'UPLOAD_PATH_NOT_ALLOWED' },
        message: expect.stringContaining('任务工作目录'),
      });
      expect(JSON.stringify(denied)).not.toContain(file);
      expect(await call(b, {
        action: 'upload', targetId: 't1', paths: [file], query: { label: 'attachment' }, __mcpSessionId: 's1',
      })).toMatchObject({ ok: false, data: { error: 'UPLOAD_TARGET_UNSUPPORTED' } });
      expect(fake.jobs).toHaveLength(count);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('上传透传 element 选择器（含常规与分块上传）并遵守目标优先级与空白回落', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-upload-target-'));
    const statSync = fs.statSync;
    const fakeSizes = new Map<string, number>();
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof statSync>) => {
      const result = statSync(...args);
      const size = fakeSizes.get(String(args[0]));
      if (result && size !== undefined) Object.assign(result, { size });
      return result;
    }) as typeof statSync);
    try {
      const small = path.join(root, 'id.png');
      fs.writeFileSync(small, Buffer.from([1, 2, 3]));
      const big = path.join(root, 'video.mp4');
      fs.writeFileSync(big, Buffer.from([4, 5, 6]));
      fakeSizes.set(fs.realpathSync(big), 31_000_000);

      const fake = fakeControl({ version: '0.4.61' });
      fake.responses.set('upload', (payload) =>
        payload.op === 'finish'
          ? { ok: true, files: [{ name: 'video.mp4', size: 31_000_000 }] }
          : payload.op
            ? { ok: true }
            : { ok: true, files: [{ name: 'id.png', size: 3 }] });
      const b = backend(fake.control, async () => [root]);
      await call(b, { action: 'tabs' });

      const lastUploadPayload = () => fake.jobs.filter(([kind]) => kind === 'upload').at(-1)?.[1];

      expect(
        await call(b, {
          action: 'upload',
          targetId: 't1',
          paths: [small],
          element: '#id-card',
          __mcpSessionId: 's1',
        }),
      ).toMatchObject({ ok: true });
      expect(lastUploadPayload()).toMatchObject({ tabId: 7, selector: '#id-card' });
      expect(lastUploadPayload()).not.toHaveProperty('ref');

      expect(
        await call(b, {
          action: 'upload',
          targetId: 't1',
          paths: [small],
          element: '  #cover-input  ',
          __mcpSessionId: 's1',
        }),
      ).toMatchObject({ ok: true });
      expect(lastUploadPayload()).toMatchObject({ selector: '#cover-input' });

      const beforeChunked = fake.jobs.length;
      expect(
        await call(b, {
          action: 'upload',
          targetId: 't1',
          paths: [big],
          element: '#video-upload',
          __mcpSessionId: 's1',
        }),
      ).toMatchObject({ ok: true, data: { files: [{ name: 'video.mp4', size: 31_000_000 }] } });
      const chunkSteps = fake.jobs
        .slice(beforeChunked)
        .filter(([kind]) => kind === 'upload')
        .map(([, payload]) => payload);
      expect(chunkSteps.map((step) => step.op)).toEqual(['begin', 'chunk', 'finish']);
      for (const step of chunkSteps) {
        expect(step).toMatchObject({ tabId: 7, selector: '#video-upload' });
        expect(step).not.toHaveProperty('ref');
      }

      await call(b, {
        action: 'upload',
        targetId: 't1',
        paths: [small],
        inputRef: 'r9',
        ref: 'r2',
        selector: '#sel',
        element: '#el',
        __mcpSessionId: 's1',
      });
      expect(lastUploadPayload()).toMatchObject({ ref: 'r9' });
      expect(lastUploadPayload()).not.toHaveProperty('selector');

      await call(b, {
        action: 'upload',
        targetId: 't1',
        paths: [small],
        inputRef: '   ',
        ref: 'r2',
        selector: '#sel',
        element: '#el',
        __mcpSessionId: 's1',
      });
      expect(lastUploadPayload()).toMatchObject({ ref: 'r2' });
      expect(lastUploadPayload()).not.toHaveProperty('selector');

      await call(b, {
        action: 'upload',
        targetId: 't1',
        paths: [small],
        selector: '#sel',
        element: '#el',
        __mcpSessionId: 's1',
      });
      expect(lastUploadPayload()).toMatchObject({ selector: '#sel' });
      expect(lastUploadPayload()).not.toHaveProperty('ref');

      await call(b, {
        action: 'upload',
        targetId: 't1',
        paths: [small],
        selector: '   ',
        element: '#el',
        __mcpSessionId: 's1',
      });
      expect(lastUploadPayload()).toMatchObject({ selector: '#el' });
      expect(lastUploadPayload()).not.toHaveProperty('ref');

      await call(b, {
        action: 'upload',
        targetId: 't1',
        paths: [small],
        element: '   ',
        __mcpSessionId: 's1',
      });
      expect(lastUploadPayload()).toMatchObject({ selector: 'input[type=file]' });
      expect(lastUploadPayload()).not.toHaveProperty('ref');
    } finally {
      statSpy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('navigate 的显式 targetId 解析不了时报错,不新开页面', async () => {
    const fake = fakeControl({ version: '0.4.56', tabs: { 'client-aaaaaaaa': [{ id: 1, url: 'https://a.test/' }] } });
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const jobsBefore = fake.jobs.length;
    expect(await call(b, { action: 'navigate', targetId: 'gone-tab', url: 'https://b.test/' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('已不存在'),
    });
    expect(fake.jobs.length).toBe(jobsBefore);
  });

  it('wait 的 fn 在前置条件耗时之后重新计时', async () => {
    let clock = 0;
    const fake = fakeControl({ version: '0.4.56' });
    let evaluations = 0;
    fake.responses.set('wait', () => {
      clock += 5000;
      return { ok: true };
    });
    fake.responses.set('evaluate', () => ({ ok: true, result: ++evaluations >= 2 }));
    const b = new UserBrowserBackend({
      getPageControl: () => fake.control,
      reconnectWaitMs: 0,
      now: () => clock,
      logger: { info: vi.fn(), warn: vi.fn() },
    } as ConstructorParameters<typeof UserBrowserBackend>[0]);
    await call(b, { action: 'tabs' });
    expect(
      await call(b, { action: 'act', targetId: 't1', request: { kind: 'wait', selector: '#x', fn: '() => ready', timeoutMs: 1000 } }),
    ).toMatchObject({ ok: true, data: { kind: 'wait', result: true } });
    expect(evaluations).toBe(2);
  });

  it('前缀相同的两个连接各有自己的 targetId', async () => {
    const fake = fakeControl({
      version: '0.3.9',
      clients: ['abcdefgh-1111', 'abcdefgh-2222'],
      tabs: {
        'abcdefgh-1111': [{ id: 1, url: 'https://a.test/' }],
        'abcdefgh-2222': [{ id: 1, url: 'https://b.test/' }],
      },
    });
    const b = backend(fake.control);
    const listed = (await call(b, { action: 'tabs' })) as { data?: { tabs?: Array<{ targetId?: string; url?: string }> } };
    const tabs = listed.data?.tabs ?? [];
    expect(tabs).toHaveLength(2);
    expect(new Set(tabs.map((t) => t.targetId)).size).toBe(2);
  });

  it('act 的 targetId 与 profile 不属于同一连接时拒绝', async () => {
    const fake = fakeControl({
      version: '0.4.56',
      clients: ['client-aaaaaaaa', 'client-bbbbbbbb'],
      tabs: { 'client-aaaaaaaa': [{ id: 1, url: 'https://a.test/' }], 'client-bbbbbbbb': [] },
    });
    const b = backend(fake.control);
    const listed = (await call(b, { action: 'tabs', profile: 'client-aaaaaaaa' })) as {
      data?: { tabs?: Array<{ targetId?: string }> };
    };
    const targetId = listed.data?.tabs?.[0]?.targetId;
    const jobsBefore = fake.jobs.length;
    expect(
      await call(b, { action: 'act', targetId, profile: 'client-bbbbbbbb', request: { kind: 'click', ref: 'r1' } }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('不一致') });
    expect(await call(b, { action: 'snapshot', targetId, profile: 'client-bbbbbbbb' })).toMatchObject({ ok: false });
    expect(fake.jobs.length).toBe(jobsBefore);
    expect(
      await call(b, { action: 'act', targetId, profile: 'client-aaaa', request: { kind: 'click', ref: 'r1' } }),
    ).toMatchObject({ ok: true });
  });

  it('navigate 的 targetId 与 profile 属于不同连接时拒绝', async () => {
    const fake = fakeControl({
      version: '0.4.56',
      clients: ['client-aaaaaaaa', 'client-bbbbbbbb'],
      tabs: { 'client-aaaaaaaa': [{ id: 1, url: 'https://a.test/' }], 'client-bbbbbbbb': [] },
    });
    const b = backend(fake.control);
    const listed = (await call(b, { action: 'tabs', profile: 'client-aaaaaaaa' })) as {
      data?: { tabs?: Array<{ targetId?: string }> };
    };
    const targetId = listed.data?.tabs?.[0]?.targetId;
    expect(targetId).toBeTruthy();
    const jobsBefore = fake.jobs.length;
    expect(
      await call(b, { action: 'navigate', targetId, profile: 'client-bbbbbbbb', url: 'https://c.test/' }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('不一致') });
    expect(fake.jobs.length).toBe(jobsBefore);
  });

  it('缩写的 profile 匹配多个连接时拒绝,精确 id 优先', async () => {
    const fake = fakeControl({
      clients: ['client-aaaa1111', 'client-aaaa2222', 'client-aaaa'],
      tabs: { 'client-aaaa': [{ id: 1, url: 'https://b.test/' }] },
    });
    const b = backend(fake.control);
    expect(await call(b, { action: 'open', url: 'https://b.test/', profile: 'client-aaa' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('匹配多个'),
    });
    expect(await call(b, { action: 'tabs', profile: 'nope' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
      message: expect.stringContaining('未找到'),
    });
    expect(await call(b, { action: 'tabs', profile: 'client-aaa' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('匹配多个'),
    });
    expect(await call(b, { action: 'open', url: 'https://b.test/', profile: 'client-aaaa' })).toMatchObject({
      ok: true,
      data: { browser: 'client-aaaa' },
    });
  });

  it('快照:limit 传给扩展,新版扩展接受 frame,截断时说明后面还有内容', async () => {
    const fake = fakeControl({ version: '0.4.61' });
    fake.responses.set('snapshot', () => ({ ok: true, title: 'T', text: 'x', elements: '', truncated: true }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const result = await call(b, { action: 'snapshot', targetId: 't1', limit: 200, frame: 'iframe' });
    expect(fake.jobs.at(-1)?.[1]).toMatchObject({ limit: 200 });
    expect(result).toMatchObject({ ok: true, data: { truncated: true } });
    const data = result.data as { note?: string; frameNote?: string };
    expect(data.note).toContain('selector');
    expect(data.frameNote).toContain('iframe');
    const older = fakeControl({ version: '0.4.60' });
    const ob = backend(older.control);
    await call(ob, { action: 'tabs' });
    expect(await call(ob, { action: 'snapshot', targetId: 't1', frame: 'iframe' })).toMatchObject({ ok: false });
  });

  it('上传超限按单件或整批指引原页手选，恰好 1 GiB 可以开始分块', async () => {
    const gib = 1024 ** 3;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-upload-limit-'));
    const sizes = new Map<string, number>();
    const file = (name: string, size: number) => {
      const input = path.join(root, name);
      fs.writeFileSync(input, '');
      sizes.set(fs.realpathSync(input), size);
      return input;
    };
    const statSync = fs.statSync;
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof statSync>) => {
      const result = statSync(...args);
      const size = sizes.get(String(args[0]));
      if (result && size !== undefined) Object.assign(result, { size });
      return result;
    }) as typeof statSync);
    try {
      const half = file('half', gib / 2);
      const extra = file('extra', gib / 2 + 1);
      const huge = file('huge', gib + 1);
      const exact = file('exact', gib);
      const { resolveUploadFiles } = await import('../rsb-webview-upload-policy');
      await expect(resolveUploadFiles([extra], [root])).rejects.toThrow(/file exceeds/);
      await expect(resolveUploadFiles([extra], [root], gib)).rejects.toThrow(/batch exceeds/);
      for (const version of ['0.4.61', '0.4.60']) {
        const fake = fakeControl({ version });
        const b = backend(fake.control, async () => [root]);
        await call(b, { action: 'tabs' });
        const upload = (paths: string[]) => call(b, { action: 'upload', targetId: 't1', paths, __mcpSessionId: 's1' });
        for (const paths of [[huge], [half, extra, huge]]) {
          const result = await upload(paths);
          expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/单个文件超过 1 GiB.*原浏览器的当前页面手动选择/) });
          expect(result.message).not.toMatch(/分批|更新/);
        }
        expect(await upload([half, extra])).toMatchObject({ ok: false, message: expect.stringMatching(/合计超过 1 GiB.*分批.*当前页面手动选择/) });
        expect(fake.jobs.some(([kind]) => kind === 'upload')).toBe(false);
        if (version === '0.4.60') {
          expect(await upload([exact])).toMatchObject({ ok: false, message: expect.stringMatching(/30 MB.*更新到 0.4.61/) });
          expect(fake.jobs.some(([kind]) => kind === 'upload')).toBe(false);
        } else {
          for (const paths of [[exact], [half, half]]) {
            expect(await upload(paths)).toMatchObject({ ok: true });
            expect(fake.jobs.at(-1)).toMatchObject(['upload', { op: 'finish', tabId: 7 }]);
          }
        }
      }
    } finally {
      stat.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('调试接口:Chrome 不允许按需申请,能力表如实报告,扩展拒绝时不让用户去找开启入口', async () => {
    const fake = fakeControl({ version: '0.4.61' });
    expect(userBrowserCapabilities(fake.control)).toMatchObject({ pdf: false, rawProtocol: false, upload: true });
    for (const error of ['DEBUGGER_NOT_ALLOWED', 'DEBUGGER_UNAVAILABLE']) {
      fake.responses.set('pdf', () => ({ ok: false, error, message: 'needs debugger', grantPageOpened: true }));
      const b = backend(fake.control);
      await call(b, { action: 'tabs' });
      const refused = await call(b, { action: 'pdf', targetId: 't1' });
      expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('Cindy 专用浏览器') });
      expect(refused.message).not.toContain('开启」');
    }
  });

  it('配方协议会话:按需接上调试,事件随结果回传,结束即断开', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    fake.responses.set('cdp', (payload) => {
      if (payload.op === 'command' && payload.method === 'Network.getCookies')
        return { ok: true, result: { cookies: [{ name: 'sid' }] }, events: [] };
      if (payload.op === 'command')
        return {
          ok: true,
          result: {},
          events: [
            ['Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://example.test/api', method: 'GET' } }],
            ['Network.responseReceived', { requestId: 'r1', response: { status: 200, headers: {} } }],
          ],
        };
      if (payload.op === 'events')
        return { ok: true, events: [['Network.loadingFailed', { requestId: 'r1' }]] };
      return { ok: true };
    });
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    const scope = { targetId: 't1', __mcpSessionId: 's1' };
    const begun = await call(b, { action: 'recipeCommand', ...scope, recipeCommand: { method: 'Cindy.begin' } });
    const sessionId = (begun.data as { sessionId: string }).sessionId;
    expect(fake.jobs.at(-1)).toEqual([
      'cdp',
      { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7, op: 'begin' },
    ]);
    await call(b, { action: 'recipeCommand', ...scope, recipeCommand: { method: 'Cindy.captureStart', sessionId, params: { pattern: '/api' } } });
    expect(
      await call(b, { action: 'recipeCommand', ...scope, recipeCommand: { method: 'Network.getCookies', sessionId, params: {} } }),
    ).toMatchObject({ ok: true, data: { cookies: [{ name: 'sid' }] } });
    const read = await call(b, { action: 'recipeCommand', ...scope, recipeCommand: { method: 'Cindy.captureRead', sessionId } });
    expect(read).toMatchObject({
      ok: true,
      data: { entries: [{ url: 'https://example.test/api', responseStatus: 200, captureComplete: true }] },
    });
    await call(b, { action: 'recipeCommand', ...scope, recipeCommand: { method: 'Cindy.end', sessionId } });
    expect(fake.jobs.at(-1)).toEqual([
      'cdp',
      { url: 'https://example.test/a', browser: 'client-aaaaaaaa', tabId: 7, op: 'end' },
    ]);
  });

  it('任务停下时清掉它操作过的页面上的标记', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    fake.responses.set('open', (payload) => ({ ok: true, tabId: 42, url: payload.url, title: 'New' }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs', __mcpSessionId: 's1' });
    expect(await call(b, { action: 'open', url: 'https://example.test/other', __mcpSessionId: 's1' })).toMatchObject({ ok: true });
    await call(b, { action: 'act', targetId: 't1', request: { kind: 'click', ref: 'r' }, __mcpSessionId: 's1' });
    await b.clearSessionMarks('s1');
    const unmarked = fake.jobs.filter(([action]) => action === 'unmark').map(([, payload]) => payload.tabId as number).sort((x, y) => x - y);
    expect(unmarked).toEqual([7, 42]);
    await b.clearSessionMarks('s1');
    expect(fake.jobs.filter(([action]) => action === 'unmark')).toHaveLength(2);
  });

  it('focus 只在 Cindy 窗口内切页并提醒,提示模型请用户切过去完成', async () => {
    const fake = fakeControl({ version: '0.4.43' });
    fake.responses.set('focus', () => ({ ok: true, handoff: true }));
    const b = backend(fake.control);
    await call(b, { action: 'tabs' });
    expect(await call(b, { action: 'focus', targetId: 't1' })).toMatchObject({
      ok: true,
      data: { note: expect.stringContaining('不抢焦点') },
    });
  });

  it.each(['start', 'open'] as const)('waits for authentication after wake for %s and concurrent status', async action => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.68' });
      const snapshot = await fake.control.bridge.status();
      const ready = await fakeControl().control.bridge.status();
      if (!ready.ok || !snapshot.ok) throw new Error('fixture status failed');
      const handshake = { ...ready.clients[0], connected: false, trusted: false, authenticationPending: true };
      let waking = false;
      fake.control.bridge.status = vi.fn(async () => clients.length ? ready : {
        ...snapshot, clients: waking ? [handshake] : [],
      });
      fake.responses.set('open', payload => ({ ok: true, tabId: 8, url: payload.url }));
      const startBrowser = vi.fn(async () => { waking = true; });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
      const result = b.call({ action, url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(500);
      const status = b.call({ action: 'status' });
      await vi.advanceTimersByTimeAsync(100);
      clients.push(ready.clients[0].id);
      await vi.advanceTimersByTimeAsync(400);
      expect((await result).ok).toBe(true);
      expect(await status).toMatchObject({ data: { connected: true } });
    } finally { vi.useRealTimers(); }
  });

  it('joins an existing handshake without a launcher or connection history', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients });
      const ready = await fakeControl().control.bridge.status();
      if (!ready.ok) throw new Error('fixture status failed');
      vi.spyOn(fake.control.bridge, 'status').mockResolvedValueOnce({
        ...ready, clients: [{ ...ready.clients[0], trusted: false, connected: false, authenticationPending: true }],
      }).mockResolvedValue(ready);
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, logger: { info: vi.fn(), warn: vi.fn() } });
      const result = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(100);
      clients.push(ready.clients[0].id);
      await vi.advanceTimersByTimeAsync(250);
      expect((await result).ok).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('launches if the pending client disappears without connecting', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients });
      const ready = await fakeControl().control.bridge.status();
      if (!ready.ok) throw new Error('fixture status failed');
      const disconnected = { ...ready, clients: [] };
      vi.spyOn(fake.control.bridge, 'status').mockResolvedValueOnce({
        ...ready, clients: [{ ...ready.clients[0], trusted: false, connected: false, authenticationPending: true }],
      }).mockResolvedValue(disconnected);
      const startBrowser = vi.fn(async () => { clients.push(ready.clients[0].id); });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
      const result = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(250);
      expect((await result).ok).toBe(true);
      expect(startBrowser).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('gives a new handshake during reconnect its own wait after the previous client disappears', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients });
      const ready = await fakeControl().control.bridge.status();
      if (!ready.ok) throw new Error('fixture status failed');
      const pending = { ...ready.clients[0], trusted: false, connected: false, authenticationPending: true };
      vi.spyOn(fake.control.bridge, 'status')
        .mockResolvedValueOnce({ ...ready, clients: [{ ...pending, id: 'previous-client' }] })
        .mockResolvedValueOnce({ ...ready, hadConnectedClient: true, clients: [] })
        .mockResolvedValueOnce({ ...ready, clients: [pending] })
        .mockResolvedValue(ready);
      const startBrowser = vi.fn(async () => {});
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, startupWaitMs: 500, logger: { info: vi.fn(), warn: vi.fn() } });
      const result = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(750);
      clients.push(ready.clients[0].id);
      await vi.advanceTimersByTimeAsync(250);
      expect((await result).ok).toBe(true);
      expect(startBrowser).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('reports a pending handshake timeout and allows a new launch after the client disappears', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients });
      const ready = await fakeControl().control.bridge.status();
      if (!ready.ok) throw new Error('fixture status failed');
      const disconnected = { ...ready, clients: [] };
      const pending = { ...ready, clients: [{ ...ready.clients[0], trusted: false, connected: false, authenticationPending: true }] };
      const status = vi.spyOn(fake.control.bridge, 'status').mockResolvedValue(disconnected);
      const startBrowser = vi.fn(async () => { status.mockResolvedValue(pending); });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, startupWaitMs: 500, logger: { info: vi.fn(), warn: vi.fn() } });
      const first = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(500);
      expect(await first).toMatchObject({ ok: false, message: expect.stringContaining('完成认证超时') });
      const stillPending = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(500);
      expect(await stillPending).toMatchObject({ ok: false, message: expect.stringContaining('完成认证超时') });
      expect(startBrowser).toHaveBeenCalledTimes(1);
      status.mockResolvedValue(disconnected);
      startBrowser.mockImplementationOnce(async () => { clients.push(ready.clients[0].id); });
      expect((await b.call({ action: 'start' })).ok).toBe(true);
      expect(startBrowser).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not wait for an unpaired install even after another browser connected', async () => {
    const fake = fakeControl();
    const status = await fake.control.bridge.status();
    const statusRead = vi.spyOn(fake.control.bridge, 'status').mockResolvedValue({
      ...status, hadConnectedClient: true,
      clients: status.ok ? status.clients.map((c) => ({ ...c, connected: false, trusted: false })) : [],
    });
    const b = new UserBrowserBackend({ getPageControl: () => fake.control, logger: { info: vi.fn(), warn: vi.fn() } });
    expect(await call(b, { action: 'status' })).toMatchObject({ data: { connected: false, reason: 'pairing-required' } });
    expect(statusRead).toHaveBeenCalledTimes(1);
  });

  it('returns immediately when a previously connected browser remains closed', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl({ clients: [] });
      const disconnected = await fake.control.bridge.status();
      vi.spyOn(fake.control.bridge, 'status').mockResolvedValue({ ...disconnected, hadConnectedClient: true });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, reconnectWaitMs: 1000, logger: { info: vi.fn(), warn: vi.fn() } });
      expect(await call(b, { action: 'status' })).toMatchObject({ ok: true, data: { connected: false } });
    } finally { vi.useRealTimers(); }
  });

  it('waits past 2s for automatic handshake grace in status/doctor and reports pairing-required instead of disconnected', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl();
      const base = await fake.control.bridge.status();
      if (!base.ok) throw new Error('fixture status failed');
      const handshakeStartedAt = Date.now();
      vi.spyOn(fake.control.bridge, 'status').mockImplementation(async () => ({
        ...base,
        clients: base.clients.map((c) => ({
          ...c,
          connected: false,
          trusted: false,
          authenticationPending: Date.now() - handshakeStartedAt < 5_000,
        })),
      }));
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, logger: { info: vi.fn(), warn: vi.fn() } });
      const statusPending = call(b, { action: 'status' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await statusPending).toMatchObject({
        ok: true,
        data: {
          connected: false,
          reason: 'pairing-required',
          message: expect.stringContaining('还没完成配对或授权'),
        },
      });

      const shortWait = new UserBrowserBackend({
        getPageControl: () => fake.control,
        reconnectWaitMs: 500,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      vi.setSystemTime(handshakeStartedAt);
      const shortPending = call(shortWait, { action: 'doctor' });
      await vi.advanceTimersByTimeAsync(500);
      expect(await shortPending).toMatchObject({
        ok: true,
        data: {
          connected: false,
          message: expect.stringContaining('完成认证超时'),
        },
      });

      const connectingAt = Date.now();
      let handshaking = true;
      vi.spyOn(fake.control.bridge, 'status').mockImplementation(async () => {
        if (Date.now() - connectingAt >= 3_000) handshaking = false;
        return {
          ...base,
          clients: base.clients.map((c) => ({
            ...c,
            connected: !handshaking,
            trusted: !handshaking,
            authenticationPending: handshaking,
          })),
        };
      });
      const slowReadyPending = call(b, { action: 'status' });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await slowReadyPending).toMatchObject({
        ok: true,
        data: { connected: true },
      });
    } finally { vi.useRealTimers(); }
  });

  it('带文字条件的等待交给页面检查,不当作纯睡眠', async () => {
    const fake = fakeControl({ version: '0.4.46' });
    fake.responses.set('open', (payload) => ({ ok: true, tabId: 42, window: 500, url: payload.url, title: 'T' }));
    fake.responses.set('wait', () => ({ ok: true, execution: 'executed' }));
    const b = backend(fake.control);
    await call(b, { action: 'open', url: 'https://example.test/new', label: 'n' });
    const started = Date.now();
    await call(b, { action: 'act', targetId: 'n', request: { kind: 'wait', timeMs: 20000, text: '上传完成' } });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fake.jobs.at(-1)).toMatchObject(['wait', { text: '上传完成', tabId: 42 }]);
  });

  it('标签页列表被截断时不丢掉没列出来的已记住标签', async () => {
    const fake = fakeControl({ version: '0.4.46' });
    fake.responses.set('open', (payload) => ({ ok: true, tabId: 42, window: 500, url: payload.url, title: 'New' }));
    const b = backend(fake.control);
    await call(b, { action: 'open', url: 'https://example.test/new', label: 'n' });
    fake.responses.set('tabs', () => ({
      ok: true,
      tabs: [{ id: 7, url: 'https://example.test/a', title: 'A', active: true }],
      truncated: true,
    }));
    await call(b, { action: 'tabs' });
    await call(b, { action: 'act', targetId: 'n', request: { kind: 'click', ref: 'r1' } });
    expect(fake.jobs.at(-1)).toMatchObject(['click', { tabId: 42 }]);
  });

  it('浏览器重启(启动 id 变化)后忘掉之前记住的标签页', async () => {
    const fake = fakeControl({ version: '0.4.46' });
    let boot = '11111111-1111-1111-1111-111111111111';
    const connected = fake.control.bridge.connectedClients.bind(fake.control.bridge);
    (fake.control.bridge as unknown as { connectedClients: () => unknown[] }).connectedClients = () =>
      connected().map((c) => ({ ...c, boot }));
    fake.responses.set('open', (payload) => ({ ok: true, tabId: 42, window: 500, url: payload.url, title: 'New' }));
    const b = backend(fake.control);
    const opened = await call(b, { action: 'open', url: 'https://example.test/new', label: 'n' });
    const oldTarget = (opened.data as { targetId: string }).targetId;
    boot = '22222222-2222-2222-2222-222222222222';
    const before = fake.jobs.length;
    const result = await call(b, { action: 'act', targetId: 'n', request: { kind: 'click', ref: 'r1' } });
    expect(result.ok).toBe(false);
    expect(fake.jobs.slice(before).some(([action]) => action === 'click')).toBe(false);
    fake.responses.set('tabs', () => ({ ok: true, tabs: [{ id: 42, url: 'https://example.test/restored', title: 'R' }] }));
    const listed = await call(b, { action: 'tabs' });
    const relisted = (listed.data as { tabs: Array<{ targetId: string }> }).tabs[0].targetId;
    expect(relisted).not.toBe(oldTarget);
    expect((await call(b, { action: 'act', targetId: oldTarget, request: { kind: 'click', ref: 'r1' } })).ok).toBe(false);
  });

  it('扩展已连上但没配对时 status 立即说明需要配对,不空等', async () => {
    const fake = fakeControl({ version: '0.4.46' });
    const realStatus = (fake.control.bridge as unknown as { status: () => Promise<{ ok: boolean; clients: Array<Record<string, unknown>> }> }).status;
    (fake.control.bridge as unknown as { status: () => Promise<unknown> }).status = async () => {
      const s = await realStatus();
      return { ...s, clients: s.clients.map((c) => ({ ...c, connected: false, trusted: false })) };
    };
    (fake.control.bridge as unknown as { connectedClients: () => unknown[] }).connectedClients = () => [];
    const b = new UserBrowserBackend({ getPageControl: () => fake.control, reconnectWaitMs: 60_000, logger: { info: vi.fn(), warn: vi.fn() } });
    const started = Date.now();
    expect(await call(b, { action: 'status' })).toMatchObject({
      ok: true,
      data: { connected: false, reason: 'pairing-required' },
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('从没连过扩展时 status 立即报告未连接,不空等', async () => {
    const fake = fakeControl({ clients: [] });
    const b = new UserBrowserBackend({ getPageControl: () => fake.control, reconnectWaitMs: 60_000, logger: { info: vi.fn(), warn: vi.fn() } });
    const started = Date.now();
    expect(await call(b, { action: 'status' })).toMatchObject({ ok: true, data: { connected: false } });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});


describe('automatic browser startup', () => {
  it('shares one launch and waits for connection before dispatching simultaneous operations', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.68' });
      fake.responses.set('open', payload => ({ ok: true, tabId: 8, url: payload.url }));
      const startBrowser = vi.fn(async () => { setTimeout(() => clients.push('chrome'), 1000); });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
      const first = b.call({ action: 'tabs' }), second = b.call({ action: 'open', url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(500);
      expect(startBrowser).toHaveBeenCalledTimes(1);
      expect(fake.jobs).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      expect((await first).ok).toBe(true); expect((await second).ok).toBe(true);
      expect(fake.jobs.filter(([action]) => action === 'open')).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['status', 'doctor', 'profiles', 'stop'] as const)('%s never starts Chrome', async action => {
    const fake = fakeControl({ clients: [] }), startBrowser = vi.fn();
    const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
    await b.call({ action }); expect(startBrowser).not.toHaveBeenCalled();
  });

  it('does not launch for a missing plugin, a named profile, or an unsupported proxy', async () => {
    const startBrowser = vi.fn();
    const fake = fakeControl({ clients: [] });
    for (const [control, req] of [
      [null, { action: 'start' }],
      [fake.control, { action: 'start', profile: 'specific-account' }],
      [fake.control, { action: 'start', proxyServer: 'http://proxy.test' }],
    ] as const) {
      const b = new UserBrowserBackend({ getPageControl: () => control, startBrowser, startupWaitMs: 0, logger: { info: vi.fn(), warn: vi.fn() } });
      await b.call(req);
    }
    expect(startBrowser).not.toHaveBeenCalled();
  });

  it('does not launch an alternative browser while pairing is pending', async () => {
    const fake = fakeControl({ clients: [] }), startBrowser = vi.fn();
    const status = await fake.control.bridge.status();
    if (!status.ok) throw new Error('fixture status failed');
    fake.control.bridge.status = vi.fn(async () => ({ ...status, clients: [{
      id: 'pending', browser: 'chrome' as const, version: '0.4.68', protocolVersion: '0.4.13',
      connected: false, trusted: false, identitySupported: true, nativeBindingRequired: true,
      origin: 'chrome-extension://fixture', extensionId: 'fixture',
    }] }));
    const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
    expect((await b.call({ action: 'start' })).ok).toBe(false);
    expect(startBrowser).not.toHaveBeenCalled(); expect(fake.jobs).toHaveLength(0);
  });

  it('launches the default browser for a profile-less request that joins a profile request already waiting', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.68' });
      fake.responses.set('open', payload => ({ ok: true, tabId: 8, url: payload.url }));
      const startBrowser = vi.fn(async () => { setTimeout(() => clients.push('chrome'), 1000); });
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
      const named = b.call({ action: 'tabs', profile: 'specific-account' });
      await vi.advanceTimersByTimeAsync(100);
      expect(startBrowser).not.toHaveBeenCalled();
      const unnamed = b.call({ action: 'open', url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(1500);
      expect(startBrowser).toHaveBeenCalledTimes(1);
      expect((await unnamed).ok).toBe(true);
      await named;
    } finally { vi.useRealTimers(); }
  });

  it('stops waiting as soon as the launched browser reports an extension that still needs pairing', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl({ clients: [] }), startBrowser = vi.fn(async () => {});
      const empty = await fake.control.bridge.status();
      if (!empty.ok) throw new Error('fixture status failed');
      let pairing = false;
      fake.control.bridge.status = vi.fn(async () => ({ ...empty, clients: pairing ? [{
        id: 'pending', browser: 'chrome' as const, version: '0.4.68', protocolVersion: '0.4.13',
        connected: false, trusted: false, identitySupported: true, nativeBindingRequired: true,
        origin: 'chrome-extension://fixture', extensionId: 'fixture',
      }] : [] }));
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, logger: { info: vi.fn(), warn: vi.fn() } });
      const call = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(600);
      pairing = true;
      await vi.advanceTimersByTimeAsync(1000);
      const result = await call;
      expect(startBrowser).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain('配对');
    } finally { vi.useRealTimers(); }
  });

  it('reports disconnected when startup completes but no extension arrives', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl({ clients: [] }), startBrowser = vi.fn(async () => {});
      const b = new UserBrowserBackend({ getPageControl: () => fake.control, startBrowser, startupWaitMs: 1000, logger: { info: vi.fn(), warn: vi.fn() } });
      const call = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1000);
      expect((await call).ok).toBe(false); expect(fake.jobs).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('waits during reconnect grace for a previously-connected extension without re-launching Chrome', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.68' });
      const baseStatus = await fake.control.bridge.status();
      if (!baseStatus.ok) throw new Error('fixture status failed');
      fake.control.bridge.status = vi.fn(async () => ({
        ...baseStatus,
        hadConnectedClient: true,
        clients: clients.map((id) => ({
          id,
          browser: 'chrome' as const,
          version: '0.4.68',
          protocolVersion: '0.4.13',
          connected: true,
          trusted: true,
          identitySupported: true,
          nativeBindingRequired: false,
          origin: 'chrome-extension://fixture',
          extensionId: 'fixture',
        })),
      }));
      const startBrowser = vi.fn(async () => {});
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        startBrowser,
        reconnectWaitMs: 4000,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      const pending = b.call({ action: 'tabs' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(startBrowser).not.toHaveBeenCalled();
      clients.push('client-aaaaaaaa');
      await vi.advanceTimersByTimeAsync(500);
      expect((await pending).ok).toBe(true);
      expect(startBrowser).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('never launches a duplicate browser when the user browser is already running', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl({ clients: [] });
      const startBrowser = vi.fn(async () => {});
      const isBrowserRunning = vi.fn(async () => true);
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        startBrowser,
        isBrowserRunning,
        reconnectWaitMs: 1000,
        startupWaitMs: 1000,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      const first = b.call({ action: 'open', url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(1500);
      const firstResult = await first;
      expect(firstResult.ok).toBe(false);
      expect(firstResult.message).toContain('已在运行');
      expect(startBrowser).not.toHaveBeenCalled();

      const second = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1500);
      const secondResult = await second;
      expect(secondResult.ok).toBe(false);
      expect(secondResult.message).toContain('已在运行');
      expect(startBrowser).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('wakes a macOS 0-window browser immediately and enforces cooldown if waking fails to connect', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.73' });
      fake.responses.set('open', (payload) => ({ ok: true, tabId: 9, url: payload.url }));
      const startBrowser = vi.fn(async () => {
        setTimeout(() => clients.push('client-aaaaaaaa'), 300);
      });
      const inspectBrowserState = vi.fn(async () => ({ running: true, hasWindow: false }));
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        startBrowser,
        inspectBrowserState,
        reconnectWaitMs: 8_000,
        startupWaitMs: 2_000,
        launchCooldownMs: 30_000,
        logger: { info: vi.fn(), warn: vi.fn() },
      });

      const woken = b.call({ action: 'open', url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(500);
      expect((await woken).ok).toBe(true);
      expect(startBrowser).toHaveBeenCalledTimes(1);

      const disconnected = fakeControl({ clients: [], version: '0.4.73' });
      const stuckStart = vi.fn(async () => {});
      const b2 = new UserBrowserBackend({
        getPageControl: () => disconnected.control,
        startBrowser: stuckStart,
        inspectBrowserState: async () => ({ running: true, hasWindow: false }),
        reconnectWaitMs: 8_000,
        startupWaitMs: 1_000,
        launchCooldownMs: 30_000,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      const firstFail = b2.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await firstFail).ok).toBe(false);
      expect(stuckStart).toHaveBeenCalledTimes(1);

      const cooled = await b2.call({ action: 'start' });
      expect(cooled.ok).toBe(false);
      expect(cooled.message).toContain('避免反复重试启动');
      expect(stuckStart).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('wakes a macOS browser with only offscreen or minimized windows after reconnect grace', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.77' });
      fake.responses.set('open', (payload) => ({ ok: true, tabId: 12, url: payload.url }));
      const startBrowser = vi.fn(async () => {
        setTimeout(() => clients.push('client-aaaaaaaa'), 200);
      });
      const inspectBrowserState = vi.fn(async () => ({
        running: true,
        hasWindow: true,
        hasVisibleWindow: false,
      }));
      const logger = { info: vi.fn(), warn: vi.fn() };
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        startBrowser,
        inspectBrowserState,
        reconnectWaitMs: 1_000,
        startupWaitMs: 2_000,
        logger,
      });

      const pending = b.call({ action: 'open', url: 'https://example.test/' });
      await vi.advanceTimersByTimeAsync(500);
      expect(startBrowser).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await pending).ok).toBe(true);
      expect(startBrowser).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        'user-browser running with no visible windows; waking browser in background',
      );
    } finally { vi.useRealTimers(); }
  });

  it('reports the host device name and window probe details when skipping launch on a visible browser', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeControl({ clients: [] });
      const startBrowser = vi.fn(async () => {});
      const logger = { info: vi.fn(), warn: vi.fn() };
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        getDeviceName: () => 'Dash的Mac Studio',
        startBrowser,
        inspectBrowserState: async () => ({
          running: true,
          hasWindow: true,
          hasVisibleWindow: true,
        }),
        reconnectWaitMs: 500,
        logger,
      });

      expect(await b.call({ action: 'status' })).toMatchObject({
        ok: true,
        data: {
          connected: false,
          deviceName: 'Dash的Mac Studio',
          message: expect.stringContaining('当前任务电脑（Dash的Mac Studio）'),
        },
      });

      const pending = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      expect(result).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: expect.stringContaining('当前任务电脑（Dash的Mac Studio）：检测到用户浏览器已在运行'),
      });
      expect(startBrowser).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        'user-browser already running while extension disconnected; skipping launch',
        { hasWindow: true, hasVisibleWindow: true, hadConnected: false },
      );
    } finally { vi.useRealTimers(); }
  });

  it('enforces a cooldown after a timed-out launch and resets once an extension connects', async () => {
    vi.useFakeTimers();
    try {
      const clients: string[] = [];
      const fake = fakeControl({ clients, version: '0.4.68' });
      const startBrowser = vi.fn(async () => {});
      const b = new UserBrowserBackend({
        getPageControl: () => fake.control,
        startBrowser,
        isBrowserRunning: async () => false,
        startupWaitMs: 1000,
        launchCooldownMs: 30_000,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      const first = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1000);
      expect((await first).ok).toBe(false);
      expect(startBrowser).toHaveBeenCalledTimes(1);

      const second = await b.call({ action: 'start' });
      expect(second.ok).toBe(false);
      expect(second.message).toContain('避免反复重试启动');
      expect(startBrowser).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      const third = b.call({ action: 'start' });
      await vi.advanceTimersByTimeAsync(1000);
      expect((await third).ok).toBe(false);
      expect(startBrowser).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('clears targets, sessionTabs, clientBoots, everReady, and recipePumps on dispose()', async () => {
    const fake = fakeControl({ version: '0.4.68' });
    const origConnected = fake.control.bridge.connectedClients.bind(fake.control.bridge);
    fake.control.bridge.connectedClients = () =>
      origConnected().map((c) => ({ ...c, boot: 'boot-dispose-1' }));
    fake.responses.set('cdp', () => ({ ok: true }));

    const b = backend(fake.control);
    const internals = b as unknown as {
      targets: Map<string, unknown>;
      sessionTabs: Map<string, unknown>;
      clientBoots: Map<string, unknown>;
      everReady: Set<string>;
      recipePumps: Map<string, unknown>;
    };

    expect((await call(b, { action: 'tabs' })).ok).toBe(true);
    expect(
      (await call(b, { action: 'snapshot', targetId: 't1', __mcpSessionId: 's-dispose' } as unknown as Parameters<typeof call>[1])).ok,
    ).toBe(true);
    const begun = await call(b, {
      action: 'recipeCommand',
      targetId: 't1',
      __mcpSessionId: 's-dispose',
      recipeCommand: { method: 'Cindy.begin' },
    } as unknown as Parameters<typeof call>[1]);
    expect(begun.ok).toBe(true);

    expect(internals.targets.size).toBeGreaterThan(0);
    expect(internals.sessionTabs.size).toBeGreaterThan(0);
    expect(internals.clientBoots.size).toBeGreaterThan(0);
    expect(internals.everReady.size).toBeGreaterThan(0);
    expect(internals.recipePumps.size).toBeGreaterThan(0);

    await b.dispose();

    expect(internals.targets.size).toBe(0);
    expect(internals.sessionTabs.size).toBe(0);
    expect(internals.clientBoots.size).toBe(0);
    expect(internals.everReady.size).toBe(0);
    expect(internals.recipePumps.size).toBe(0);

    const jobsBeforeClear = fake.jobs.length;
    await b.clearSessionMarks('s-dispose');
    expect(fake.jobs.slice(jobsBeforeClear)).toEqual([]);

    expect(await call(b, { action: 'tabs' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('does not repopulate recipePumps or sessionTabs when an in-flight Cindy.begin settles after dispose()', async () => {
    const fake = fakeControl({ version: '0.4.68' });
    let resolveBegin!: (value: { ok: boolean; [key: string]: unknown }) => void;
    const origAct = fake.control.bridge.act.bind(fake.control.bridge);
    fake.control.bridge.act = vi.fn(async (action: unknown, payloadInput?: unknown) => {
      const payload = (payloadInput ?? {}) as Record<string, unknown>;
      if (action === 'cdp' && payload.op === 'begin') {
        fake.jobs.push([String(action), payload]);
        return await new Promise<{ ok: boolean; [key: string]: unknown }>((resolve) => {
          resolveBegin = resolve;
        });
      }
      return origAct(action, payloadInput);
    });
    fake.responses.set('cdp', () => ({ ok: true }));

    const b = backend(fake.control);
    const internals = b as unknown as {
      sessionTabs: Map<string, unknown>;
      recipePumps: Map<string, unknown>;
    };
    await call(b, { action: 'tabs' });
    const pendingBegin = call(b, {
      action: 'recipeCommand',
      targetId: 't1',
      __mcpSessionId: 's-race',
      recipeCommand: { method: 'Cindy.begin' },
    } as unknown as Parameters<typeof call>[1]);
    await vi.waitFor(() => expect(resolveBegin).toBeDefined());

    await b.dispose();
    resolveBegin({ ok: true });
    const res = await pendingBegin;

    expect(res).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
    expect(internals.recipePumps.size).toBe(0);
    expect(internals.sessionTabs.size).toBe(0);
    expect(fake.jobs.some(([action, payload]) => action === 'cdp' && payload.op === 'end')).toBe(true);
  });

  it('forwards __mcpSessionId as bridge.act options.taskId without polluting job payloads', async () => {
    const fake = fakeControl({ version: '0.4.73' });
    fake.responses.set('open', (payload) => ({ ok: true, tabId: 42, url: payload.url, title: 'Opened' }));
    const b = backend(fake.control);
    const actMock = fake.control.bridge.act as ReturnType<typeof vi.fn>;

    await call(b, { action: 'tabs', __mcpSessionId: 'task-1' });
    await call(b, { action: 'open', url: 'https://example.test/work', __mcpSessionId: 'task-1' });
    await call(b, { action: 'snapshot', targetId: 't1', __mcpSessionId: 'task-1' });
    await call(b, { action: 'act', targetId: 't1', request: { kind: 'click', ref: 'r1' }, __mcpSessionId: 'task-1' });
    await b.clearSessionMarks('task-1');

    const calls = actMock.mock.calls as Array<[string, Record<string, unknown>, { taskId?: string } | undefined]>;
    expect(calls.find(([action]) => action === 'tabs')?.[2]).toBeUndefined();
    for (const action of ['open', 'snapshot', 'click', 'unmark']) {
      const match = calls.find(([kind]) => kind === action);
      expect(match?.[2]).toEqual({ taskId: 'task-1' });
      expect('taskId' in (match?.[1] ?? {})).toBe(false);
    }
  });

  it('reclaims active recipe sessions when a tab is closed or the browser boot changes', async () => {
    const fake = fakeControl({
      version: '0.4.68',
      tabs: {
        'client-aaaaaaaa': [
          { id: 7, url: 'https://example.test/a', title: 'A', active: true },
          { id: 8, url: 'https://example.test/b', title: 'B', active: false },
        ],
      },
    });
    let currentBoot = 'boot-1';
    const origConnected = fake.control.bridge.connectedClients.bind(fake.control.bridge);
    fake.control.bridge.connectedClients = () =>
      origConnected().map((c) => ({ ...c, boot: currentBoot }));
    fake.responses.set('cdp', () => ({ ok: true }));
    fake.responses.set('close', () => ({ ok: true }));

    const b = backend(fake.control);
    const internals = b as unknown as {
      recipePumps: Map<string, unknown>;
    };
    try {
      await call(b, { action: 'tabs' });
      const b1 = await call(b, {
        action: 'recipeCommand',
        targetId: 't1',
        recipeCommand: { method: 'Cindy.begin' },
      });
      const b2 = await call(b, {
        action: 'recipeCommand',
        targetId: 't2',
        recipeCommand: { method: 'Cindy.begin' },
      });
      expect(b1.ok && b2.ok).toBe(true);
      expect(internals.recipePumps.size).toBe(2);

      expect((await call(b, { action: 'close', targetId: 't1' })).ok).toBe(true);
      expect(internals.recipePumps.size).toBe(1);
      expect(fake.jobs.some(([action, payload]) => action === 'cdp' && payload.op === 'end')).toBe(true);

      currentBoot = 'boot-2';
      expect((await call(b, { action: 'tabs' })).ok).toBe(true);
      expect(internals.recipePumps.size).toBe(0);
    } finally {
      await b.dispose();
    }
  });

  it('reclaims active recipe sessions on act:close, TAB_CLOSED error, tabs reconciliation, and non-parity missing tab', async () => {
    const tabList: Tab[] = [
      { id: 7, url: 'https://example.test/a', title: 'A', active: true },
      { id: 8, url: 'https://example.test/b', title: 'B', active: false },
      { id: 9, url: 'https://example.test/c', title: 'C', active: false },
    ];
    const fake = fakeControl({
      version: '0.4.68',
      tabs: { 'client-aaaaaaaa': tabList },
    });
    fake.responses.set('cdp', () => ({ ok: true }));
    fake.responses.set('close', () => ({ ok: true }));
    fake.responses.set('snapshot', () => ({ ok: false, error: 'TAB_CLOSED', message: 'tab closed' }));

    const b = backend(fake.control);
    const internals = b as unknown as {
      recipePumps: Map<string, unknown>;
      recipeSessions: { size: number };
    };
    try {
      await call(b, { action: 'tabs' });
      for (const targetId of ['t1', 't2', 't3']) {
        expect((await call(b, {
          action: 'recipeCommand',
          targetId,
          recipeCommand: { method: 'Cindy.begin' },
        })).ok).toBe(true);
      }
      expect(internals.recipePumps.size).toBe(3);
      expect(internals.recipeSessions.size).toBe(3);

      expect((await call(b, { action: 'act', targetId: 't1', request: { kind: 'close' } })).ok).toBe(true);
      expect(internals.recipePumps.size).toBe(2);
      expect(internals.recipeSessions.size).toBe(2);

      expect((await call(b, { action: 'snapshot', targetId: 't2' })).ok).toBe(false);
      expect(internals.recipePumps.size).toBe(1);
      expect(internals.recipeSessions.size).toBe(1);

      tabList.splice(0, tabList.length);
      expect((await call(b, { action: 'tabs' })).ok).toBe(true);
      expect(internals.recipePumps.size).toBe(0);
      expect(internals.recipeSessions.size).toBe(0);
    } finally {
      await b.dispose();
    }

    const legacyTabs: Tab[] = [
      { id: 11, url: 'https://example.test/legacy', title: 'Legacy', active: true },
    ];
    const legacyFake = fakeControl({
      version: '0.4.23',
      tabs: { 'client-aaaaaaaa': legacyTabs },
    });
    const legacyBackend = backend(legacyFake.control);
    const legacyInternals = legacyBackend as unknown as {
      recipeSessions: {
        begin(scope: string, transport: { send: () => Promise<unknown>; subscribe: () => () => void; dispose: () => void }): string;
        size: number;
      };
    };
    const legacyDispose = vi.fn();
    try {
      const legacyListed = await call(legacyBackend, { action: 'tabs' });
      const canonicalTargetId = (legacyListed.data as { tabs: Array<{ targetId: string }> }).tabs[0].targetId;
      legacyInternals.recipeSessions.begin(JSON.stringify(['', '', canonicalTargetId]), {
        send: async () => ({}),
        subscribe: () => () => {},
        dispose: legacyDispose,
      });
      expect(legacyInternals.recipeSessions.size).toBe(1);

      legacyTabs.splice(0, legacyTabs.length);
      expect((await call(legacyBackend, { action: 'snapshot', targetId: canonicalTargetId })).ok).toBe(false);
      expect(legacyInternals.recipeSessions.size).toBe(0);
      expect(legacyDispose).toHaveBeenCalledOnce();
    } finally {
      await legacyBackend.dispose();
    }
  });
});
