import { serializeModelRoutes } from '@cindy/maker-shared/model-route';
import { describe, expect, it } from 'vitest';

import {
  BOT_MODEL_CHAIN_MAX,
  nextBotModelRoute,
  normalizeBotModelChain,
  normalizeBotProfileModelChain,
  primaryBotModelRoute,
  selectBotFallbackRoute,
} from '../botModelChain';

describe('Bot model chain', () => {
  it('skips all backup models on a failed location but keeps the same provider available elsewhere', () => {
    const primary = {
      harness: 'pi' as const, model: 'primary', agentDeviceId: 'offline', providerId: 'provider', effort: '' as const, fastMode: false,
    };
    const otherModel = { ...primary, model: 'backup', providerId: 'different-provider' };
    const online = { ...primary, agentDeviceId: 'online' };
    const chain = [primary, otherModel, online];
    expect(selectBotFallbackRoute(chain, primary, [], null, () => undefined).route).toMatchObject(otherModel);
    expect(selectBotFallbackRoute(chain, primary, [], null, () => undefined, undefined, 'offline').route)
      .toMatchObject(online);
  });

  it('keeps a read-only guest lane on this computer and off plugin engines when falling back', () => {
    const primary = { harness: 'codex' as const, model: 'gpt', providerId: 'openai', effort: '' as const, fastMode: false };
    const remote = { ...primary, agentDeviceId: 'other-mac' };
    const plugin = { ...primary, harness: 'acp' as const, model: 'default', providerId: 'acp-plugin:agy:agy' };
    const local = { ...primary, harness: 'pi' as const, model: 'local-backup', providerId: 'pi-provider' };
    const chain = [primary, remote, plugin, local];
    expect(selectBotFallbackRoute(chain, primary, [], null, () => undefined).route).toMatchObject(remote);
    expect(selectBotFallbackRoute(chain, primary, [], null, () => undefined, undefined, undefined, true).route)
      .toMatchObject(local);
    expect(selectBotFallbackRoute([primary, remote, plugin], primary, [], null, () => undefined, undefined, undefined, true))
      .toMatchObject({ route: null, routeLocked: true });
  });

  it('keeps a legacy single-model Bot as a one-route chain', () => {
    expect(
      normalizeBotModelChain(undefined, {
        harness: 'pi',
        model: 'z-ai/glm-5.3-flash',
        providerId: 'xd',
        effort: 'medium',
        fastMode: true,
      }),
    ).toEqual([
      {
        harness: 'pi',
        model: 'z-ai/glm-5.3-flash',
        providerId: 'xd',
        effort: 'medium',
        fastMode: true,
      },
    ]);
  });

  it('keeps only the first route of an older multi-route chain', () => {
    const routes = Array.from({ length: 7 }, (_, index) => ({
      harness: index % 2 === 0 ? 'pi' : 'codex',
      model: `model-${index}`,
      providerId: `provider-${index}`,
      effort: '',
      fastMode: false,
    }));
    routes.splice(2, 0, { ...routes[0]! });

    const normalized = normalizeBotModelChain(routes);

    expect(BOT_MODEL_CHAIN_MAX).toBe(1);
    expect(normalized.map((route) => route.model)).toEqual(['model-0']);
  });

  it('drops invalid entries without replacing a valid ordered chain from legacy fields', () => {
    expect(
      normalizeBotModelChain(
        [null, { harness: 'pi', model: '  ' }, { harness: 'pi', model: 'good' }],
        { harness: 'claude', model: 'legacy' },
      ),
    ).toEqual([
      {
        harness: 'pi',
        model: 'good',
        providerId: null,
        effort: '',
        fastMode: false,
      },
    ]);
  });

  it('uses the first complete route as the runtime primary', () => {
    expect(
      primaryBotModelRoute([
        { harness: 'codex', model: 'first', providerId: 'a' },
        { harness: 'pi', model: 'second', providerId: 'b' },
      ]),
    ).toMatchObject({ harness: 'codex', model: 'first', providerId: 'a' });
  });

  it('falls through in configured order and skips a route already proven bad', () => {
    const chain = [
      { harness: 'pi', model: 'primary', providerId: 'xd' },
      { harness: 'codex', model: 'fallback-1', providerId: 'openai' },
      { harness: 'claude', model: 'fallback-2', providerId: null },
    ];
    expect(
      nextBotModelRoute(
        chain,
        { harness: 'pi', model: 'primary', providerId: null },
        ['codex\u0000openai\u0000fallback-1'],
      ),
    ).toMatchObject({ harness: 'claude', model: 'fallback-2' });
  });

  it('treats the harness as part of the route identity', () => {
    const chain = [
      { harness: 'claude', model: 'shared', providerId: 'xd' },
      { harness: 'pi', model: 'shared', providerId: 'xd' },
      { harness: 'codex', model: 'last', providerId: 'openai' },
    ];
    expect(
      nextBotModelRoute(
        chain,
        { harness: 'claude', model: 'shared', providerId: 'xd' },
        ['claude-code\u0000xd\u0000shared'],
      ),
    ).toMatchObject({ harness: 'pi', model: 'shared', providerId: 'xd' });
  });

  it('locates the exact provider before an implicit same-model route', () => {
    const chain = [
      { harness: 'pi', model: 'shared', providerId: null },
      { harness: 'pi', model: 'shared', providerId: 'xd' },
      { harness: 'codex', model: 'last', providerId: 'openai' },
    ];
    expect(
      nextBotModelRoute(
        chain,
        { harness: 'pi', model: 'shared', providerId: 'xd' },
      ),
    ).toMatchObject({ harness: 'codex', model: 'last' });
  });

  it('skips an unusable harness without stopping later provider fallback', () => {
    const chain = [
      { harness: 'pi', model: 'primary', providerId: 'xd' },
      { harness: 'codex', model: 'remote-incompatible', providerId: 'openai' },
      { harness: 'pi', model: 'remote-safe', providerId: 'other' },
    ];
    expect(
      nextBotModelRoute(
        chain,
        { harness: 'pi', model: 'primary', providerId: 'xd' },
        [],
        (route) => route.harness === 'pi',
      ),
    ).toMatchObject({ harness: 'pi', model: 'remote-safe' });
  });

  it('stops after the last configured route instead of guessing from the catalog', () => {
    expect(
      nextBotModelRoute(
        [{ harness: 'pi', model: 'only', providerId: 'xd' }],
        { harness: 'pi', model: 'only', providerId: 'xd' },
      ),
    ).toBeNull();
  });
});

it('preserves locations through persistence and ordered fallback', () => {
  const local = { harness: 'codex' as const, model: 'same-model', providerId: 'openai', effort: 'medium', fastMode: false };
  const shared = { ...local, agentDeviceId: 'share:one' };
  const other = { ...local, agentDeviceId: 'device-two' };
  for (const route of [shared, local, other]) expect(normalizeBotModelChain(JSON.parse(JSON.stringify([route])))).toEqual([route]);
  const chain = [shared, local, other];
  expect(nextBotModelRoute(chain, shared)).toEqual(local);
  expect(nextBotModelRoute(chain, local)).toEqual(other);
  expect(nextBotModelRoute(chain, other)).toBeNull();
});

it('mirrors the primary location on save and clears it when only the fallback is remote', () => {
  const local = { harness: 'codex' as const, model: 'same-model', providerId: 'openai', effort: '', fastMode: false };
  const remote = { ...local, agentDeviceId: 'share:one' };
  const saved = normalizeBotProfileModelChain({ modelChain: [remote, local] });
  expect(saved.agentDeviceId).toBe('share:one');
  const restored = normalizeBotProfileModelChain({ ...saved, modelChain: [local, remote] });
  expect(restored.agentDeviceId).toBeNull();
  expect(normalizeBotModelChain(JSON.parse(JSON.stringify(restored)).modelChain)).toEqual([local]);
});

it('round trips remote forms without exposing a same-named local source to older peers', () => {
  const route = { harness: 'codex' as const, model: 'same-model', providerId: 'openai', effort: '', fastMode: false, agentDeviceId: 'share:one' };
  const wire = JSON.parse(serializeModelRoutes([route]));
  expect(wire[0].providerId).not.toBe('openai');
  delete wire[0].agentDeviceId;
  expect(normalizeBotModelChain(wire)).toEqual([route]);
});

it('round-trips host, remote and shared plugin models and rejects damaged sources', () => {
  const plugin = { harness: 'acp' as const, model: 'sample-model', providerId: 'acp-plugin:sample:engine', effort: 'high', fastMode: false };
  const remotePlugin = { ...plugin, agentDeviceId: 'other-device' };
  const sharedPlugin = { ...plugin, agentDeviceId: 'share:friend' };
  const fallback = { harness: 'pi' as const, model: 'other', providerId: 'source', effort: '', fastMode: false };
  const wire = JSON.parse(serializeModelRoutes([plugin, remotePlugin, sharedPlugin, fallback]));
  expect(wire[1].providerId).not.toBe(plugin.providerId);
  expect(wire[2].providerId).not.toBe(plugin.providerId);
  expect(wire.map((route: unknown) => normalizeBotModelChain([route])[0])).toEqual([plugin, remotePlugin, sharedPlugin, fallback]);
  expect(nextBotModelRoute(wire, plugin)).toEqual(remotePlugin);
  expect(nextBotModelRoute(wire, remotePlugin)).toEqual(sharedPlugin);
  expect(nextBotModelRoute(wire, sharedPlugin)).toEqual(fallback);
  expect(normalizeBotModelChain([
    { ...plugin, harness: 'claude' }, { ...plugin, providerId: 'source' },
  ])).toEqual([]);
});
