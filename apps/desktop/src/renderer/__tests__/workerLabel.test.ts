import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import { createWorkerLabel, getBuiltinWorkerPillLabel, getWorkerDisplayIdentity, requestWorkerLabelSuggestions, shouldShowWorkerLabel, workerRoleForLabel } from '../features/cc-agent/workerLabel';

describe('worker label helpers', () => {
  it('generates stable labels from role names', () => {
    expect(createWorkerLabel('reviewer', [])).toBe('reviewer');
    expect(createWorkerLabel('Code Review', [])).toBe('code-review');
    expect(createWorkerLabel('评审', [])).toBe('worker');
  });

  it('deduplicates generated labels', () => {
    expect(createWorkerLabel('developer', ['developer'])).toBe('developer-2');
    expect(createWorkerLabel('developer', ['developer', 'developer-2'])).toBe('developer-3');
  });

  it('hides labels that duplicate the role', () => {
    expect(shouldShowWorkerLabel('developer', 'developer')).toBe(false);
    expect(shouldShowWorkerLabel('developer', 'developer-2')).toBe(true);
    expect(shouldShowWorkerLabel('developer', null)).toBe(false);
  });
});

describe('built-in Worker pill labels', () => {
  const t = ((key: string) => key === 'orca.createWorker.templates.developer.name' ? '开发' : key) as TFunction;

  it.each([
    ['developer', null, '开发'],
    ['developer-5', null, '开发 5'],
    ['developer-4-next', '4-next', '开发 #developer-4-next'],
    ['Developer-4-next', 'Developer-4-next', '开发 #Developer-4-next'],
    ['developer-', 'developer-', '开发 #developer-'],
    ['team-ui', 'team-ui', '开发 #team-ui'],
    ['team-ui-2', 'team-ui-2', '开发 #team-ui-2'],
  ])('renders %s without changing its spoken identity', (label, pillLabel, accessibleName) => {
    const member = { workerId: 'a', role: 'developer', label };
    expect(getBuiltinWorkerPillLabel(member, [member], t)).toBe(pillLabel);
    expect(getWorkerDisplayIdentity(member, [member], t).name).toBe(accessibleName);
  });

  it.each([
    [['developer-4-next', '4-next'], ['developer-4-next', '4-next']],
    [['developer-5', '5'], [null, '#5']],
    [['developer-developer-next', 'developer-next', 'next'], ['developer-developer-next', 'developer-next', 'next']],
  ])('keeps names distinct in a team with %j', (labels, expected) => {
    const members = labels.map((label, index) => ({ workerId: String(index), role: 'developer', label }));
    expect(members.map(member => getBuiltinWorkerPillLabel(member, members, t))).toEqual(expected);
  });

  it('leaves non-built-in namesakes and named companions on the existing identity path', () => {
    const first = { workerId: 'a', role: '前端开发', label: 'frontend' };
    const second = { ...first, workerId: 'b', label: 'frontend-2' };
    const companion = { workerId: 'c', role: 'developer', label: 'developer-custom', bot: { name: '伙伴' } };
    expect(getBuiltinWorkerPillLabel(first, [first, second], t)).toBeNull();
    expect(getWorkerDisplayIdentity(first, [first, second], t).name).toBe('前端开发 #frontend');
    expect(getBuiltinWorkerPillLabel(companion, [companion], t)).toBeNull();
  });
});

describe('worker label suggestions', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('skips IPC for built-in and ASCII roles', () => {
    const suggest = vi.fn();
    vi.stubGlobal('window', { electronAPI: { orcaSuggestWorkerLabels: suggest } });
    expect(requestWorkerLabelSuggestions(['reviewer', 'developer', 'tester', 'Build QA'])).toBeUndefined();
    expect(suggest).not.toHaveBeenCalled();
  });

  it('uses the original role when a suggestion request fails', async () => {
    vi.stubGlobal('window', { electronAPI: { orcaSuggestWorkerLabels: vi.fn().mockRejectedValue(new Error('offline')) } });
    const suggestions = await requestWorkerLabelSuggestions(['审核']);
    expect(createWorkerLabel(workerRoleForLabel('审核', suggestions), ['worker'])).toBe('worker-2');
  });
});
