import { describe, expect, it, vi } from 'vitest';
import type { GhostHarnessDecl } from '@cindy/plugin-protocol';

import { handleGhostEngineSettingsRequest } from '../ghostEngineSettingsEndpoint.js';

const declared: readonly GhostHarnessDecl[] = [{ id: 'agy', name: 'Antigravity', protocol: 'acp', entry: 'agy-acp.js' }];

function setup(options: { harnesses?: readonly GhostHarnessDecl[] | undefined | null; gesture?: boolean; window?: boolean;
  engine?: ReturnType<Parameters<typeof handleGhostEngineSettingsRequest>[0]['registeredEngine']> } = {}) {
  let gesture = options.gesture ?? true;
  const consumeUserGesture = vi.fn(() => { const had = gesture; gesture = false; return had; });
  const open = vi.fn(() => options.window ?? true);
  const call = async (method: string, body = '', current = true) => {
    const result = await handleGhostEngineSettingsRequest({
      method, readBodyText: async () => body, isCurrent: () => current,
      declared: () => ('harnesses' in options ? options.harnesses : declared),
      registeredEngine: () => options.engine,
      consumeUserGesture, open,
    });
    return result.status;
  };
  return { call, consumeUserGesture, open };
}

describe('handleGhostEngineSettingsRequest', () => {
  it('opens the settings of a declared engine once per click', async () => {
    const { call, open } = setup();
    expect(await call('POST', '{"id":"agy"}')).toBe(200);
    expect(open).toHaveBeenCalledExactlyOnceWith('agy');
    expect(await call('POST', '{"id":"agy"}')).toBe(403);
    expect(open).toHaveBeenCalledOnce();
  });

  it('does nothing without a click Cindy saw in the page', async () => {
    const { call, open } = setup({ gesture: false });
    expect(await call('POST', '{"id":"agy"}')).toBe(403);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ['an engine the plugin does not declare', '{"id":"codex"}', 403],
    ['an engine key of another plugin', '{"id":"other-plugin:agy"}', 403],
    ['a body that is not JSON', 'agy', 400],
    ['a missing id', '{}', 400],
    ['an id that is not text', '{"id":7}', 400],
    ['an extra field', '{"id":"agy","tab":"billing"}', 400],
    ['an oversized body', JSON.stringify({ id: 'a'.repeat(400) }), 400],
  ])('refuses %s and keeps the click', async (_name, body, status) => {
    const { call, consumeUserGesture, open } = setup();
    expect(await call('POST', body)).toBe(status);
    expect(open).not.toHaveBeenCalled();
    expect(consumeUserGesture).not.toHaveBeenCalled();
  });

  it.each([
    ['another method', { method: 'GET' }, 405],
    ['a plugin that declares no engine', { harnesses: undefined }, 403],
    ['a plugin that is not installed', { harnesses: null }, 404],
    ['a page of a previous account or install', { current: false }, 403],
  ] as const)('refuses %s', async (_name, input, status) => {
    const { call, open } = setup('harnesses' in input ? { harnesses: input.harnesses } : {});
    expect(await call('method' in input ? input.method : 'POST', '{"id":"agy"}', 'current' in input ? input.current : true)).toBe(status);
    expect(open).not.toHaveBeenCalled();
  });

  it('reports that nothing was opened when no window can show the settings', async () => {
    const { call } = setup({ window: false });
    expect(await call('POST', '{"id":"agy"}')).toBe(503);
  });

  it('refuses a pure host-routed harness declaration without consuming the user click', async () => {
    const { call, consumeUserGesture, open } = setup({
      harnesses: [{
        id: 'grok',
        name: 'Grok Harness',
        protocol: 'acp',
        entry: 'grok-acp.js',
        hostModelRouting: { protocols: ['openai-responses'] },
      }],
    });
    expect(await call('POST', '{"id":"grok"}')).toBe(403);
    expect(open).not.toHaveBeenCalled();
    expect(consumeUserGesture).not.toHaveBeenCalled();
  });

  it('opens a host-routed engine with its own Google sign-in only after a click', async () => {
    const hostModelRouting = { protocols: ['openai-responses'] as ['openai-responses'] };
    const { call, open } = setup({
      harnesses: [{ ...declared[0]!, hostModelRouting }],
      engine: { hostModelRoutingDeclared: true, accounts: { methods: [{ id: 'google', kind: 'browser', label: 'Google' }] } },
    });
    expect(await call('POST', '{"id":"agy"}')).toBe(200);
    expect(await call('POST', '{"id":"agy"}')).toBe(403);
    expect(open).toHaveBeenCalledExactlyOnceWith('agy');
  });
});
