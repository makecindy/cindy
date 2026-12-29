import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostTaskAgentLocation } from './agent-location.ts';

function locations() {
  const calls: string[] = [];
  const side = (name: string) => ({
    captureAccess: (id: string) => { calls.push(`${name}:capture:${id}`); return () => { calls.push(`${name}:check`); }; },
    prepareAccess: async (id: string) => { calls.push(`${name}:prepare:${id}`); return () => { calls.push(`${name}:check`); }; },
    readRuntimeCatalog: async (id: string, ...rest: unknown[]) => {
      calls.push(`${name}:catalog:${id}:${JSON.stringify(rest)}`);
      return { views: [], stale: false } as never;
    },
  });
  return { calls, location: createHostTaskAgentLocation(side('device'), side('share')) };
}

test('a task location reads your computers through the account link and shared models through the received share', async () => {
  const f = locations();
  (await f.location.prepareAccess('device-b'))();
  f.location.captureAccess('device-b')();
  await f.location.readRuntimeCatalog('device-b', 'codex', 'gpt-x', 'openai', true);
  assert.deepEqual(f.calls.splice(0), [
    'device:capture:device-b', 'device:check', 'device:capture:device-b', 'device:check',
    'device:catalog:device-b:["codex","gpt-x","openai",true]',
  ]);
  (await f.location.prepareAccess('share:abc'))();
  f.location.captureAccess('share:abc')();
  await f.location.readRuntimeCatalog('share:abc', 'claude-code', 'opus', 'anthropic', false);
  assert.deepEqual(f.calls, [
    'share:prepare:share:abc', 'share:check', 'share:capture:share:abc', 'share:check',
    'share:catalog:share:abc:["claude-code","opus","anthropic",false]',
  ]);
});
