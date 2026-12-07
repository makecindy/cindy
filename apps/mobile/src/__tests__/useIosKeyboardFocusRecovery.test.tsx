// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GestureResponderEvent } from 'react-native';
import {
  useIosKeyboardFocusRecovery,
  type IosKeyboardFocusRecovery,
  type KeyboardEventSource,
} from '@/session/useIosKeyboardFocusRecovery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const keyboardListeners = new Map<string, Set<() => void>>();

const fakeKeyboard: KeyboardEventSource = {
  addListener(event: string, listener: () => void) {
    let set = keyboardListeners.get(event);
    if (!set) {
      set = new Set();
      keyboardListeners.set(event, set);
    }
    set.add(listener);
    return {
      remove() {
        set?.delete(listener);
      },
    };
  },
};

function emitKeyboard(event: string) {
  for (const listener of [...(keyboardListeners.get(event) ?? [])]) {
    listener();
  }
}

function touchEvent(pageX: number, pageY: number): GestureResponderEvent {
  return { nativeEvent: { pageX, pageY } } as unknown as GestureResponderEvent;
}

describe('useIosKeyboardFocusRecovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    keyboardListeners.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    keyboardListeners.clear();
  });

  function mount(options?: { enabled?: boolean; editable?: boolean }) {
    const blur = vi.fn();
    const focus = vi.fn();
    const onBlurFallback = vi.fn();
    let api!: IosKeyboardFocusRecovery;

    function Harness({
      enabled = true,
      editable = true,
    }: {
      enabled?: boolean;
      editable?: boolean;
    }) {
      api = useIosKeyboardFocusRecovery({
        enabled,
        editable,
        blur,
        focus,
        onBlurFallback,
        keyboard: fakeKeyboard,
      });
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(
        <Harness
          enabled={options?.enabled ?? true}
          editable={options?.editable ?? true}
        />,
      );
    });
    return {
      get api() {
        return api;
      },
      blur,
      focus,
      onBlurFallback,
      unmount: () => act(() => root.unmount()),
    };
  }

  it('cycles blur -> focus on tap after keyboard hides while focused, suppressing transient blur', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow');
      // Keyboard hides without resigning focus (e.g. alert window or sheet).
      emitKeyboard('keyboardDidHide');

      // Re-tapping the input triggers blur -> next-frame focus.
      h.api.onTouchStart(touchEvent(100, 200));
      h.api.onTouchEnd(touchEvent(102, 203));

      expect(h.blur).toHaveBeenCalledTimes(1);
      // Transient blur during recovery must be suppressed so the card stays open.
      expect(h.api.onBlur()).toBe(true);
      expect(h.focus).not.toHaveBeenCalled();

      vi.advanceTimersByTime(20);
      expect(h.focus).toHaveBeenCalledTimes(1);

      // Focus lands and completes recovery; subsequent real blur is not suppressed.
      h.api.onFocus();
      expect(h.api.onBlur()).toBe(false);
      expect(h.onBlurFallback).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('ignores drags beyond tap drift threshold', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidHide');

      h.api.onTouchStart(touchEvent(100, 200));
      h.api.onTouchEnd(touchEvent(100, 230));

      expect(h.blur).not.toHaveBeenCalled();
      expect(h.focus).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('does not recover when keyboard is still visible or after a real blur', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow');
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).not.toHaveBeenCalled();

      // Normal blur followed by keyboardDidHide must not arm recovery.
      expect(h.api.onBlur()).toBe(false);
      emitKeyboard('keyboardDidHide');
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('invokes onBlurFallback if focus() is refused during recovery', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidHide');

      expect(h.api.recoverIfNeeded()).toBe(true);
      expect(h.blur).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(300);
      expect(h.focus).toHaveBeenCalledTimes(1);
      expect(h.onBlurFallback).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('is a no-op when disabled or non-editable', () => {
    const disabled = mount({ enabled: false });
    const readonly = mount({ editable: false });
    try {
      disabled.api.onFocus();
      emitKeyboard('keyboardDidHide');
      expect(disabled.api.recoverIfNeeded()).toBe(false);

      readonly.api.onFocus();
      emitKeyboard('keyboardDidHide');
      expect(readonly.api.recoverIfNeeded()).toBe(false);
    } finally {
      disabled.unmount();
      readonly.unmount();
    }
  });
});
