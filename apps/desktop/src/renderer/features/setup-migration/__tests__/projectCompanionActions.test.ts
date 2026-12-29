import { describe, expect, it, vi } from 'vitest';
import type { ProjectCopyReport } from '@cindy/device-link';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import type { BotProjectOption } from '../../../../shared/botWorkbench';
import {
  transferProjectCompanion,
  validCompanionPlan,
  verifiedCompanionProjects,
  type CompanionTransferPorts,
} from '../projectCompanionActions';

function fixture() {
  const plan = { botId: 'qa', projects: ['/copy', '/move'], mcp: ['Calendar'], connectionCount: 1, unavailable: 0, workspace: false };
  const selection = { plan, actorId: 'cloud-id', source: 'source', target: 'target' };
  const reports = plan.projects.map((source, i): ProjectCopyReport => ({
    source, destination: '/new' + source, complete: true, verification: 'verified',
    conflicts: [], skipped: [], sourceFiles: i ? 'trashed' : 'kept',
    missing: 1, added: 1, identical: 0, localOnly: 0, sessions: 0, restored: 0, unchanged: 0,
    workers: 0, memory: 0, worktrees: 0, repositoryConflict: false,
  }));
  const cloud: CompanionCloudSnapshot = {
    enabled: true, selfDeviceId: 'target', humanActorId: null, demotedBotIds: [],
    actors: [{ id: 'cloud-id', name: 'QA', externalId: 'qa', avatar: null, homeDeviceId: 'source' }],
  };
  let options: BotProjectOption[] = [
    ...reports.flatMap((report, i) => [
      { name: 'QA', id: 'src-' + i, path: report.source, deviceId: 'source', linked: true, available: false },
      { name: 'QA', id: 'dst-' + i, path: report.destination, linked: false, available: true },
    ]),
    { name: 'other', id: 'unrelated', path: '/move', deviceId: 'other', linked: true, available: false },
  ];
  function arrive() {
    cloud.actors[0].homeDeviceId = 'target';
    cloud.actors[0].restoreReport = {
      completedAt: Date.now(), profile: true, restoredMemories: 1, memories: 1, skills: 2,
      restoredSkills: 2, inserted: 1, hasMoreOlder: false, missingAttachments: 0, incomplete: false,
    };
  }
  const ports: CompanionTransferPorts = {
    current: () => true,
    snapshot: async () => cloud,
    choices: async () => ({
      homeDeviceId: cloud.actors[0].homeDeviceId,
      mode: cloud.actors[0].homeDeviceId === 'target' ? 'local' : 'remote',
      targets: [{ isSelf: true, online: true, deviceId: 'target', name: 'QA Mini' }],
    }),
    plan: async () => ({ ...plan, projects: ['/copy'], unavailable: 1 }),
    resumeLocal: vi.fn(async () => ({ ok: false as const, code: 'BUSY' as const })),
    send: vi.fn(async () => { arrive(); return { ok: true as const }; }),
    list: async () => options,
    link: vi.fn(async (_bot, id, linked) => {
      options = options.map(row => row.id === id ? { ...row, linked } : row);
      return options;
    }),
    wait: async () => {},
  };
  return { plan, selection, reports, ports, cloud, arrive,
    run: (verifyOnly = false) => transferProjectCompanion(selection, reports, ports, verifyOnly) };
}

it('uses only verified local folders, preserves copies and unlinks only the moved source after linking the new one', async () => {
  const f = fixture();
  expect(await f.run()).toBe('linked');
  expect(f.ports.send).toHaveBeenCalledWith('qa', 'target');
  expect(vi.mocked(f.ports.link).mock.calls).toEqual([
    ['qa', 'dst-0', true], ['qa', 'dst-1', true], ['qa', 'src-1', false],
  ]);
  expect(await f.run(true)).toBe('linked');
  expect(f.ports.send).toHaveBeenCalledTimes(1);
  expect(f.ports.link).toHaveBeenCalledTimes(3);
  expect(await f.run()).toBe('changed');
});

it('finishes the local handover once, links verified projects and keeps a missing model on the checklist', async () => {
  const f = fixture();
  const actor = f.cloud.actors[0];
  actor.homeDeviceId = 'target';
  actor.needsModelSetup = true;
  f.cloud.demotedBotIds.push('qa');
  f.ports.resumeLocal = vi.fn(async () => {
    actor.needsModelSetup = false;
    f.cloud.demotedBotIds = [];
    f.arrive();
    actor.restoreReport!.missingModelAtArrival = true;
    return { ok: true as const };
  });
  expect(await f.run(true)).toBe('review');
  expect(await f.run(true)).toBe('review');
  expect(f.ports.resumeLocal).toHaveBeenCalledExactlyOnceWith('qa', 'target', 'cloud-id');
  expect(f.ports.send).not.toHaveBeenCalled();
  expect(f.ports.link).toHaveBeenCalledTimes(3);
});

it('does not resume a different home or claim success on an unconfirmed model recovery', async () => {
  const f = fixture();
  const actor = f.cloud.actors[0];
  actor.needsModelSetup = true;
  f.cloud.demotedBotIds.push('qa');
  expect(await f.run(true)).toBe('pending');
  expect(f.ports.resumeLocal).not.toHaveBeenCalled();
  actor.homeDeviceId = 'target';
  expect(await f.run(true)).toBe('pending');
  expect(f.ports.resumeLocal).toHaveBeenCalledTimes(1);
  expect(f.ports.send).not.toHaveBeenCalled();
  expect(f.ports.link).not.toHaveBeenCalled();
});

it('requires all linked projects to have distinct verified destinations and completed reports', async () => {
  const f = fixture();
  for (const patch of [{ verification: 'changed' }, { complete: false }, { sourceFiles: 'unknown' },
    { destination: '/new/move' }, { token: 'preview' }, { omitted: { remote: 1 } }, { skipped: ['a'] },
  ]) {
    const [first, second] = f.reports;
    expect(verifiedCompanionProjects(f.plan, [{ ...first, ...patch } as ProjectCopyReport, second])).toBeUndefined();
  }
  f.reports.pop();
  expect(await f.run()).toBe('blocked');
  expect(f.ports.send).not.toHaveBeenCalled();
});

it('requires the same actor, links, MCP list and owner before a handover', async () => {
  for (const change of ['actor', 'owner', 'mcp', 'models', 'links', 'unavailable']) {
    const f = fixture();
    if (change === 'actor') f.cloud.actors[0].id = 'other';
    if (change === 'owner') f.ports.current = () => false;
    if (change === 'mcp') f.ports.plan = async () => ({ ...f.plan, mcp: ['another'] });
    if (change === 'models') f.ports.plan = async () => ({ ...f.plan, models: ['Other'] });
    if (change === 'links') f.ports.plan = async () => ({ ...f.plan, projects: ['/move'], unavailable: 1 });
    if (change === 'unavailable') f.ports.plan = async () => undefined;
    expect(['blocked', 'changed']).toContain(await f.run());
    expect(f.ports.send).not.toHaveBeenCalled();
    expect(f.ports.link).not.toHaveBeenCalled();
  }
  const { plan } = fixture();
  expect(validCompanionPlan({ ...plan, mcp: ['a\nb'] }, 'qa')).toBe(false);
  expect(validCompanionPlan({ ...plan, projects: ['/a', '/a'] }, 'qa')).toBe(false);
  expect(validCompanionPlan(plan, 'someone')).toBe(false);
});

describe('explicit online handover only', () => {
  it.each(['takeOver', 'unavailable', 'local'] as const)('never switches in %s mode', async mode => {
    const f = fixture();
    f.ports.choices = async () => ({ mode, homeDeviceId: 'source', targets: [] });
    expect(await f.run()).toBe('blocked');
    expect(f.ports.send).not.toHaveBeenCalled();
  });

  it('does not interrupt a reply, retry an uncertain switch or link a demoted shadow', async () => {
    const f = fixture();
    f.ports.send = vi.fn(async () => ({ ok: false as const, code: 'BUSY' as const }));
    expect(await f.run()).toBe('busy');
    expect(f.ports.send).toHaveBeenCalledTimes(1);
    f.ports.send = vi.fn(async () => { throw new Error('offline'); });
    expect(await f.run()).toBe('pending');
    expect(await f.run(true)).toBe('pending');
    expect(f.ports.send).toHaveBeenCalledTimes(1);
    f.arrive();
    f.cloud.demotedBotIds = ['qa'];
    expect(await f.run(true)).toBe('pending');
    expect(f.ports.link).not.toHaveBeenCalled();
    f.cloud.demotedBotIds = [];
    expect(await f.run(true)).toBe('linked');
    expect(f.ports.send).toHaveBeenCalledTimes(1);
  });

  it('does not write if any link is missing or cloud restore was incomplete', async () => {
    for (const scenario of ['missing', 'incomplete', 'unavailable']) {
      const f = fixture();
      f.arrive();
      if (scenario === 'missing') f.ports.list = async () => [];
      if (scenario === 'incomplete') f.cloud.actors[0].restoreReport!.incomplete = true;
      if (scenario === 'unavailable') (await f.ports.list('qa'))[1].available = false;
      expect(await f.run(true)).toBe('review');
      expect(f.ports.link).not.toHaveBeenCalled();
    }
  });

  it('retains every prior link when a write fails or has no effect', async () => {
    const f = fixture();
    f.ports.link = vi.fn(() => f.ports.list('qa'));
    expect(await f.run()).toBe('review');
    expect(vi.mocked(f.ports.link).mock.calls).toEqual([['qa', 'dst-0', true]]);
  });
});
