// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import { watchWindowShown } from '../windowShown';

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('watchWindowShown', () => {
  it('does not call the listener during synchronous native subscription', () => {
    let onHidden: ((hidden: boolean) => void) | undefined;
    Object.assign(window, {
      electronAPI: {
        onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
          onHidden = listener;
          listener(true);
          return () => {};
        },
      },
    });
    const onChange = vi.fn();
    const view = watchWindowShown(onChange);

    expect(onChange).not.toHaveBeenCalled();
    expect(view.shown()).toBe(false);

    onHidden?.(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    view.dispose();
  });
});
