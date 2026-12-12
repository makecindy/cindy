// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';

import { useLiveErrorSourceProvider } from '@/hooks/useLiveErrorSourceProvider';

let latest: string | null = null;

function Probe({
  error,
  sessionId,
  providerId,
}: {
  error: string | null;
  sessionId: string;
  providerId: string | null;
}) {
  latest = useLiveErrorSourceProvider(error, sessionId, providerId);
  return null;
}

afterEach(() => {
  cleanup();
  latest = null;
});

describe('useLiveErrorSourceProvider', () => {
  it('错误出现时快照当时的 provider,之后切 provider 不跟随', () => {
    const { rerender } = render(
      createElement(Probe, { error: null, sessionId: 's1', providerId: 'xd' }),
    );
    expect(latest).toBeNull();

    act(() => {
      rerender(createElement(Probe, { error: 'insufficient_quota', sessionId: 's1', providerId: 'xd' }));
    });
    expect(latest).toBe('xd');

    act(() => {
      rerender(createElement(Probe, { error: 'insufficient_quota', sessionId: 's1', providerId: 'openai' }));
    });
    expect(latest).toBe('xd');
  });

  it('同一错误文本跨任务复用组件实例时,按新任务重新取值', () => {
    const { rerender } = render(
      createElement(Probe, { error: 'insufficient_quota', sessionId: 's1', providerId: 'xd' }),
    );
    expect(latest).toBe('xd');

    act(() => {
      rerender(createElement(Probe, { error: 'insufficient_quota', sessionId: 's2', providerId: 'openai' }));
    });
    expect(latest).toBe('openai');
  });

  it('错误清除后快照归零;再次报错重新取值', () => {
    const { rerender } = render(
      createElement(Probe, { error: 'quota exceeded', sessionId: 's1', providerId: 'xd' }),
    );
    expect(latest).toBe('xd');

    act(() => {
      rerender(createElement(Probe, { error: null, sessionId: 's1', providerId: 'openai' }));
    });
    expect(latest).toBeNull();

    act(() => {
      rerender(createElement(Probe, { error: 'quota exceeded again', sessionId: 's1', providerId: 'openai' }));
    });
    expect(latest).toBe('openai');
  });
});
