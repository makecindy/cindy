import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkerLabel, requestWorkerLabelSuggestions, shouldShowWorkerLabel, workerRoleForLabel } from '../features/cc-agent/workerLabel';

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
