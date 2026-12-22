import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { changeLibrary, readLibrary } from '../library.js';

it('persists execution-only defaults without losing a saved case or its shared route', () => {
  const root = mkdtempSync(join(tmpdir(), 'cindy-test-library-'));
  try {
    const file = join(root, 'library.json');
    const execution = {
      agentKind: 'codex',
      providerId: 'shared',
      agentDeviceId: 'device',
      model: 'vision',
    } as const;
    const decision = { agentKind: 'codex', providerId: 'xd', model: 'review' } as const;
    const input = { target: 'game', count: 3, goal: 'Open the menu' } as const;
    const parse = () => input;
    const route = (value: unknown) => {
      if (value === execution) return execution;
      if (value === decision) return decision;
      throw Error('INVALID_MODEL');
    };
    const defaults = (value: unknown) => changeLibrary(file, 'defaults', value, parse, route);
    const { cases } = changeLibrary(file, 'save', { name: 'Menu', input }, parse, route);
    defaults({ decision, execution });
    expect(readLibrary(file)).toStrictEqual({ defaults: { decision, execution }, cases });
    expect(() => defaults({ decision: false, execution })).toThrow('INVALID_MODEL');
    expect(readLibrary(file).defaults).toStrictEqual({ decision, execution });
    const single = defaults({ decision: undefined, execution });
    expect(single).toStrictEqual({ defaults: { execution }, cases });
    expect(readLibrary(file)).toStrictEqual(single);
    expect(defaults({ execution })).toStrictEqual(single);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
