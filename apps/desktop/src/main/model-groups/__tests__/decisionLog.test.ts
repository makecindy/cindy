import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelGroupResolveResult } from '../../../shared/modelGroups.js';

const paths = vi.hoisted(() => ({ file: '' }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'owner-1',
  ownerScopedPath: () => paths.file,
}));

import { readModelGroupDecisions, recordModelGroupDecision } from '../decisionLog.js';

const routed = (n: number): ModelGroupResolveResult => ({
  outcome: 'routed',
  groupName: `路线 ${n}`,
  route: { agentKind: 'codex', providerId: 'chatgpt-work', model: 'gpt-5.6', effort: 'high' },
  modelName: 'GPT-5.6',
  sourceName: 'ChatGPT Plus',
  why: 'expiring',
  quota: { usedPercent: 39, resetAtMs: 1_000, windowMs: 7 * 86_400_000 },
  trace: [],
});

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-group-decisions-'));
  paths.file = path.join(dir, 'model-group-decisions.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('model group decision log', () => {
  it('keeps the 50 newest picks, newest first, with only group and model facts on disk', () => {
    for (let n = 1; n <= 51; n += 1) recordModelGroupDecision({ type: 'route', id: `r${n}` }, routed(n), n);
    const decisions = readModelGroupDecisions();
    expect(decisions).toHaveLength(50);
    expect(decisions[0]).toEqual({
      at: 51, groupType: 'route', groupId: 'r51', groupName: '路线 51', outcome: 'routed',
      agentKind: 'codex', providerId: 'chatgpt-work', model: 'gpt-5.6', modelName: 'GPT-5.6', sourceName: 'ChatGPT Plus',
      effort: 'high', why: 'expiring', quota: { usedPercent: 39, resetAtMs: 1_000, windowMs: 7 * 86_400_000 },
    });
    expect(decisions.at(-1)?.groupId).toBe('r2');
  });

  it('records unavailable but not a deleted group, drops entries left by old modes, and treats a corrupt file as no history', () => {
    recordModelGroupDecision({ type: 'route', id: 'gone' }, { outcome: 'missing', groupName: '旧路线', trace: [] }, 1);
    expect(fs.existsSync(paths.file)).toBe(false);

    fs.writeFileSync(paths.file, JSON.stringify({ decisions: [{ at: 1, groupType: 'mode', groupId: 'm1', groupName: '深入', outcome: 'unavailable' }] }));
    recordModelGroupDecision({ type: 'route', id: 'r9' }, { outcome: 'unavailable', groupName: '省着用', trace: [] }, 2);
    expect(readModelGroupDecisions()).toEqual([{ at: 2, groupType: 'route', groupId: 'r9', groupName: '省着用', outcome: 'unavailable' }]);

    fs.writeFileSync(paths.file, '{not json');
    expect(readModelGroupDecisions()).toEqual([]);
    recordModelGroupDecision({ type: 'route', id: 'r1' }, routed(1), 3);
    expect(readModelGroupDecisions().map((item) => item.groupId)).toEqual(['r1']);
  });

  it('keeps where a picked source runs when it is on another computer', () => {
    const remote = routed(1);
    if (remote.outcome === 'routed') remote.route = { ...remote.route, agentDeviceId: 'dev-2' };
    recordModelGroupDecision({ type: 'route', id: 'r1' }, remote, 1);
    expect(readModelGroupDecisions()[0]).toMatchObject({ providerId: 'chatgpt-work', agentDeviceId: 'dev-2' });
  });

  it('keeps a pick that went on to credits with when its quota returns, and shows a reason it does not know as no reason', () => {
    const credits = routed(1);
    if (credits.outcome === 'routed') {
      credits.why = 'creditsFallback';
      credits.trace = [{
        agentKind: 'codex', providerId: 'chatgpt-work', model: 'gpt-5.6', modelName: 'GPT-5.6', sourceName: 'ChatGPT Plus',
        state: 'picked', why: 'creditsFallback', quota: null, limitedUntilMs: 9_000,
      }];
    }
    recordModelGroupDecision({ type: 'route', id: 'r1' }, credits, 1);
    expect(readModelGroupDecisions()[0]).toMatchObject({ why: 'creditsFallback', limitedUntilMs: 9_000 });

    fs.writeFileSync(paths.file, JSON.stringify({ decisions: [{ ...readModelGroupDecisions()[0], why: 'fromNextVersion' }] }));
    const [unknown] = readModelGroupDecisions();
    expect(unknown).toMatchObject({ outcome: 'routed', sourceName: 'ChatGPT Plus' });
    expect('why' in unknown).toBe(false);
  });
});
