import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { normalizeMobileAgentCapabilities, type MobileAgentCapabilities } from '@/session/agentCapabilities';
import * as cache from '@/session/agentCapabilitiesCache';

type Loader = (agent: string) => Promise<MobileAgentCapabilities>;

function pickerLoader(page: string) {
  const file = `app/sessions/${page}.tsx`;
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const callbacks = new Map<string, string>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)
      && ['loadNewSessionCapabilities', 'loadComposerAgentCapabilities'].includes(node.name.getText())) {
      callbacks.set(node.name.getText(), node.initializer.arguments[0].getText());
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'loadCapabilities'
      && node.parent.properties.some(p => ts.isPropertyAssignment(p) && p.initializer.getText() === 'selectUnifiedComposerModel')) {
      callbacks.set('composerPicker', node.initializer.getText());
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const declarations = Array.from(callbacks, ([name, code]) => `const ${name} = ${code};`);
  const js = ts.transpileModule(declarations.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (deviceId: string, invoke: RemoteInvoke, openLink: (id: string) => Promise<void>): Loader => {
    const scope = {
      ...cache, normalizeMobileAgentCapabilities, openLink,
      selectedDeviceId: deviceId, selectedDeviceIdRef: { current: deviceId },
      modelCapabilitiesDeviceId: deviceId, orcaRemoteAgentDeviceId: null,
      maker: createMobileMakerTransport({ deviceId, invoke }),
    };
    const name = page === 'new' ? 'loadNewSessionCapabilities' : 'composerPicker';
    return new Function(...Object.keys(scope), `${js} return ${name};`)(...Object.values(scope));
  };
}

const newPicker = pickerLoader('new');
const sessionPicker = pickerLoader('[sessionId]');
const payload = { availableModels: [{ id: 'model', displayName: 'Model' }] };

afterEach(() => {
  cache.resetAgentCapabilitiesCache();
  vi.useRealTimers();
});

it.each(['codex', 'claude-code', 'pi'])('both pickers share one cold %s read and reuse fresh capabilities', async agent => {
  for (const [first, second] of [[newPicker, sessionPicker], [sessionPicker, newPicker]]) {
    const device = first === newPicker ? 'new-first' : 'session-first';
    const invoke = vi.fn(async () => payload as never);
    const openLink = vi.fn(async () => {});
    const load = first(device, invoke, openLink);
    const join = second(device, invoke, openLink);
    const [a, b] = await Promise.all([load(agent), join(agent)]);
    expect(a.availableModels[0].id).toBe('model');
    expect(b).toEqual(a);
    expect(await load(agent)).toEqual(a);
    expect(await join(agent)).toEqual(a);
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(openLink).toHaveBeenCalledWith(device);
    expect(invoke.mock.calls).toEqual([[device, 'maker:get-capabilities', [agent]]]);
  }
});

it('does not publish a late response across devices or a cache reset', async () => {
  let finish!: (raw: unknown) => void;
  const deferred = new Promise(resolve => { finish = resolve; });
  const openLink = async () => {};
  const old = newPicker('a', () => deferred as Promise<never>, openLink)('pi');
  const other = sessionPicker('b', async () => payload as never, openLink);
  expect((await other('pi')).availableModels[0].id).toBe('model');
  cache.resetAgentCapabilitiesCache();
  finish(payload);
  await old;
  expect(cache.getCachedAgentCapabilities(cache.buildAgentCapabilitiesCacheKey('a', 'pi'))).toBeNull();
});

it('retires denied capabilities and allows a later retry', async () => {
  const invoke = vi.fn(async () => payload as never);
  const load = sessionPicker('host', invoke, async () => {});
  await load('codex');
  cache.markAgentCapabilitiesStaleForDevice('host');
  invoke.mockRejectedValueOnce(new Error('[ACCESS_DENIED]'));
  await expect(load('codex')).rejects.toThrow('ACCESS_DENIED');
  expect(cache.getCachedAgentCapabilities(cache.buildAgentCapabilitiesCacheKey('host', 'codex'))).toBeNull();
  expect((await load('codex')).availableModels[0].id).toBe('model');
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('shares a transient retry with a concurrent picker while opening the link', async () => {
  vi.useFakeTimers();
  const invoke = vi.fn(async () => payload as never);
  const openLink = vi.fn(async () => {}).mockRejectedValueOnce(new Error('LINK_NOT_OPEN'));
  const maker = createMobileMakerTransport({ deviceId: 'host', invoke });
  const initial = maker.getCapabilities('pi', { openLink, retryTransient: true });
  const joined = newPicker('host', invoke, openLink)('pi');
  await vi.advanceTimersByTimeAsync(250);
  expect(await initial).toBe(payload);
  expect((await joined).availableModels[0].id).toBe('model');
  expect(openLink).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('does not send the RPC if the account changes while opening the link', async () => {
  let current = true;
  const invoke = vi.fn(async () => payload as never);
  const maker = createMobileMakerTransport({ deviceId: 'host', invoke, isCurrent: () => current });
  const openLink = async () => { current = false; };
  await expect(maker.getCapabilities('codex', { openLink })).rejects.toThrow('superseded');
  expect(invoke).not.toHaveBeenCalled();
});
