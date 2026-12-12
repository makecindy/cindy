// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DiffView } from '@/components/chat/DiffView';
import * as diffStats from '@/lib/agent-actions/diffStats';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DiffView sync vs async analysis', () => {
  it('skips requestDiffDetails when syncAnalysis already computes the diff', () => {
    const requestSpy = vi.spyOn(diffStats, 'requestDiffDetails');

    const { container, rerender } = render(
      <DiffView oldString={'alpha\nbeta\n'} newString={'alpha\ngamma\n'} />,
    );

    expect(container.textContent).toContain('beta');
    expect(container.textContent).toContain('gamma');
    expect(requestSpy).not.toHaveBeenCalled();

    rerender(<DiffView oldString={'one\ntwo\n'} newString={'one\nthree\n'} />);
    expect(container.textContent).toContain('three');
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('skips requestDiffDetails when analysis prop is supplied', () => {
    const requestSpy = vi.spyOn(diffStats, 'requestDiffDetails');
    const analysis = diffStats.computeDiffDetails('a\n', 'b\n');

    const { container } = render(
      <DiffView oldString="a\n" newString="b\n" analysis={analysis} />,
    );

    expect(container.textContent).toContain('b');
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('falls back to requestDiffDetails when input exceeds DIFF_MAIN_THREAD_MAX_CHARS and respects cancellation', async () => {
    const oversizedOld = `${'a'.repeat(diffStats.DIFF_MAIN_THREAD_MAX_CHARS + 10)}\n`;
    const oversizedNew = `${'b'.repeat(diffStats.DIFF_MAIN_THREAD_MAX_CHARS + 10)}\n`;
    let resolvePending!: (details: diffStats.DiffDetails) => void;
    const pendingPromise = new Promise<diffStats.DiffDetails>((resolve) => {
      resolvePending = resolve;
    });
    const requestSpy = vi
      .spyOn(diffStats, 'requestDiffDetails')
      .mockReturnValueOnce(pendingPromise);

    const { container, unmount } = render(
      <DiffView oldString={oversizedOld} newString={oversizedNew} />,
    );

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy).toHaveBeenCalledWith(oversizedOld, oversizedNew);
    expect(container.textContent).toContain('chat.lightbox.diffPreviewLoading');

    const resolvedDetails = diffStats.computeDiffDetails('old-line\n', 'new-line\n');
    await act(async () => {
      resolvePending(resolvedDetails);
      await pendingPromise;
    });

    expect(container.textContent).toContain('new-line');
    unmount();

    let resolveCancelled!: (details: diffStats.DiffDetails) => void;
    const cancelledPromise = new Promise<diffStats.DiffDetails>((resolve) => {
      resolveCancelled = resolve;
    });
    requestSpy.mockReturnValueOnce(cancelledPromise);

    const second = render(<DiffView oldString={oversizedOld} newString={oversizedNew} />);
    expect(requestSpy).toHaveBeenCalledTimes(2);
    second.unmount();

    await act(async () => {
      resolveCancelled(resolvedDetails);
      await cancelledPromise;
    });
  });
});
