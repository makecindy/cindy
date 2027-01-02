// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GestureResponderEvent } from 'react-native';
import {
  useIosKeyboardFocusRecovery,
  type IosKeyboardFocusRecovery,
  type KeyboardEventPayload,
  type KeyboardEventSource,
} from '@/session/useIosKeyboardFocusRecovery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const keyboardListeners = new Map<string, Set<(event?: KeyboardEventPayload) => void>>();

const fakeKeyboard: KeyboardEventSource = {
  addListener(event: string, listener: (event?: KeyboardEventPayload) => void) {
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

function emitKeyboard(event: string, payload?: KeyboardEventPayload) {
  for (const listener of [...(keyboardListeners.get(event) ?? [])]) {
    listener(payload);
  }
}

const SOFTWARE_KEYBOARD_EVENT: KeyboardEventPayload = { endCoordinates: { height: 336 } };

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

  function mount(options?: { enabled?: boolean; editable?: boolean; nativeHandlesHide?: boolean }) {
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
        nativeHandlesHide: options?.nativeHandlesHide,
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

  it('waits for native onBlur before refocusing on tap, suppressing transient blur', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');

      h.api.onTouchStart(touchEvent(100, 200));
      h.api.onTouchEnd(touchEvent(102, 203));

      expect(h.blur).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(32);
      expect(h.focus).not.toHaveBeenCalled();

      expect(h.api.onBlur()).toBe(true);
      expect(h.focus).not.toHaveBeenCalled();

      vi.advanceTimersByTime(20);
      expect(h.focus).toHaveBeenCalledTimes(1);

      h.api.onFocus();
      expect(h.api.onBlur()).toBe(false);
      expect(h.onBlurFallback).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('does not re-arm recovery when a delayed keyboardDidHide lands after refocus or with a hardware keyboard', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 55 } });
      emitKeyboard('keyboardDidHide');
      expect(h.api.recoverIfNeeded()).toBe(false);

      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      expect(h.api.recoverIfNeeded()).toBe(true);
      expect(h.api.onBlur()).toBe(true);
      vi.advanceTimersByTime(20);
      expect(h.focus).toHaveBeenCalledTimes(1);
      h.api.onFocus();

      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('ignores drags beyond tap drift threshold', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');

      h.api.onTouchStart(touchEvent(100, 200));
      h.api.onTouchEnd(touchEvent(100, 230));

      expect(h.blur).not.toHaveBeenCalled();
      expect(h.focus).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('recovers on the first tap when a sheet interrupts a software keyboard show with a zero-height completion', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 0 } });
      emitKeyboard('keyboardDidHide');
      expect(h.blur).not.toHaveBeenCalled();
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).toHaveBeenCalledTimes(1);
      expect(h.api.onBlur()).toBe(true);
      vi.advanceTimersByTime(20);
      expect(h.focus).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it.each(['before', 'after'] as const)('leaves a visible keyboard hide to native recovery when it arrives %s the zero-height completion', (order) => {
    const h = mount({ nativeHandlesHide: true });
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      if (order === 'before') emitKeyboard('keyboardDidHide');
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 0 } });
      h.api.onTouchStart(touchEvent(50, 50));
      if (order === 'after') emitKeyboard('keyboardDidHide');
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).not.toHaveBeenCalled();
      expect(h.api.recoverIfNeeded()).toBe(false);
      h.api.onFocus();
      vi.advanceTimersByTime(300);
      expect(h.focus).not.toHaveBeenCalled();
      expect(h.onBlurFallback).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('only handles a new interrupted software keyboard show after a native-owned hide', () => {
    const h = mount({ nativeHandlesHide: true });
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      expect(h.api.recoverIfNeeded()).toBe(false);
      emitKeyboard('keyboardWillShow', { endCoordinates: { height: 0 } });
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 0 } });
      expect(h.api.recoverIfNeeded()).toBe(false);
      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 0 } });
      emitKeyboard('keyboardDidHide');
      expect(h.api.recoverIfNeeded()).toBe(true);
      expect(h.blur).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('ignores zero-height events with a hardware keyboard or after iOS has restored the keyboard', () => {
    const h = mount();
    const empty = { endCoordinates: { height: 0 } };
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', empty);
      expect(h.api.recoverIfNeeded()).toBe(false);
      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidShow', empty);
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      expect(h.api.recoverIfNeeded()).toBe(false);
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 55 } });
      emitKeyboard('keyboardDidShow', empty);
      expect(h.api.recoverIfNeeded()).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('does not reuse an interrupted software keyboard expectation after a real blur', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardWillShow', SOFTWARE_KEYBOARD_EVENT);
      h.api.onBlur();
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', { endCoordinates: { height: 0 } });
      expect(h.api.recoverIfNeeded()).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('does not recover when keyboard is still visible or after a real blur', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).not.toHaveBeenCalled();

      expect(h.api.onBlur()).toBe(false);
      emitKeyboard('keyboardDidHide');
      h.api.onTouchStart(touchEvent(50, 50));
      h.api.onTouchEnd(touchEvent(50, 50));
      expect(h.blur).not.toHaveBeenCalled();
    } finally {
      h.unmount();
    }
  });

  it('falls back to onBlurFallback and cancels pending refocus if focus() is refused', () => {
    const h = mount();
    try {
      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');

      expect(h.api.recoverIfNeeded()).toBe(true);
      expect(h.blur).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(300);
      expect(h.focus).toHaveBeenCalledTimes(1);
      expect(h.onBlurFallback).toHaveBeenCalledTimes(1);

      h.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      expect(h.api.recoverIfNeeded()).toBe(true);
      vi.advanceTimersByTime(245);
      expect(h.api.onBlur()).toBe(true);
      vi.advanceTimersByTime(5);
      expect(h.onBlurFallback).toHaveBeenCalledTimes(2);
      const focusCountAtFallback = h.focus.mock.calls.length;
      vi.advanceTimersByTime(50);
      expect(h.focus).toHaveBeenCalledTimes(focusCountAtFallback);
    } finally {
      h.unmount();
    }
  });

  it('is a no-op when disabled or non-editable', () => {
    const disabled = mount({ enabled: false });
    const readonly = mount({ editable: false });
    try {
      disabled.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      expect(disabled.api.recoverIfNeeded()).toBe(false);

      readonly.api.onFocus();
      emitKeyboard('keyboardDidShow', SOFTWARE_KEYBOARD_EVENT);
      emitKeyboard('keyboardDidHide');
      expect(readonly.api.recoverIfNeeded()).toBe(false);
    } finally {
      disabled.unmount();
      readonly.unmount();
    }
  });
});
