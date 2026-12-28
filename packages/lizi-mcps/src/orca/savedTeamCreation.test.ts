import { expect, it } from 'vitest';
import { savedTeamBatchMembers } from './savedTeamCreation.js';

type Template = Parameters<typeof savedTeamBatchMembers>[0];

it('starts a saved plugin engine member with its speed as a preference', () => {
  const member = {
    role: 'developer', agent: 'acp', model: 'm', providerId: 'acp-plugin:example:engine', fast: true, followsWorkerPermissionDefault: true,
  };
  const template = {
    ok: true, labels: [],
    team: { members: [member, { ...member, modelGroup: 'route' }, { ...member, agent: 'codex', providerId: 'openai' }] },
  } as unknown as Template;
  const [engine, routed, builtin] = savedTeamBatchMembers(template);
  expect(engine).toMatchObject({ carriedFast: true, approval: { fast: true } });
  expect(engine).not.toHaveProperty('fast');
  expect(routed).not.toHaveProperty('fast');
  expect(routed).toMatchObject({ carriedFast: true });
  expect(builtin).toMatchObject({ fast: true });
});
