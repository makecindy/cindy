import { expect, it } from 'vitest';
import { botSessionRouteFields } from '../botSessionCore';

const route = { providerId: 'p', model: 'm', effort: '', fastMode: true } as const;

it('opens companion sessions with a saved engine speed as a preference', () => {
  const engine = botSessionRouteFields({}, { ...route, harness: 'acp', providerId: 'acp-plugin:example:engine' });
  expect(engine).toMatchObject({ agentKind: 'acp', carriedFastMode: true });
  expect(engine).not.toHaveProperty('fastMode');
  expect(botSessionRouteFields({}, { ...route, harness: 'codex' })).toMatchObject({ agentKind: 'codex', fastMode: true });
});
