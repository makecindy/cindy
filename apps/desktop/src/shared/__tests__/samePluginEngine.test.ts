import { expect, it } from 'vitest';
import { isSamePluginEngine } from '../pluginEngineProviderId';

it('matches accounts of one engine but not other engines or host routes', () => {
  const engine = 'acp-plugin:example:engine';
  expect(isSamePluginEngine(engine, `${engine}~abcd1234`)).toBe(true);
  expect(isSamePluginEngine(engine, 'acp-plugin:example:other')).toBe(false);
  expect(isSamePluginEngine(engine, `${engine}@openai`)).toBe(false);
  expect(isSamePluginEngine(engine, 'openai')).toBe(false);
  expect(isSamePluginEngine(null, null)).toBe(false);
});
