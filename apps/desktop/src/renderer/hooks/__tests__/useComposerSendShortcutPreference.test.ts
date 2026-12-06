// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  _resetComposerSendShortcutPreferenceForTests,
  getComposerSendShortcutPreference,
  getComposerSendShortcutLabel,
  resolveComposerEnterIntent,
  useComposerSendShortcutPreference,
  type ComposerSendShortcutPreference,
} from '../useComposerSendShortcutPreference';
import { getDefaultVoiceInputSettings } from '../../../shared/voiceInputData';

const KEY = 'chat.sendShortcutPreference';

function enterEvent(
  overrides: Partial<Pick<KeyboardEvent, 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey' | 'repeat' | 'isComposing'>> = {},
): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'Enter', ...overrides });
}

describe('useComposerSendShortcutPreference', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetComposerSendShortcutPreferenceForTests();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'darwin',
        voiceInput: {
          getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('darwin') }),
        },
      },
    });
  });

  it.each([
    ['enter', 'darwin', undefined, 'Enter'],
    ['enter', 'win32', undefined, 'Enter'],
    ['smart', 'darwin', undefined, 'Enter / ⌘+Enter'],
    ['smart', 'linux', undefined, 'Enter / Ctrl+Enter'],
    ['smart', 'darwin', { multiline: false }, 'Enter'],
    ['smart', 'darwin', { multiline: true }, '⌘+Enter'],
    ['smart', 'win32', { multiline: true }, 'Ctrl+Enter'],
    ['modifier-enter', 'darwin', undefined, '⌘+Enter'],
    ['modifier-enter', 'linux', undefined, 'Ctrl+Enter'],
  ] as const)('formats the send shortcut label for %s on %s (%o)', (preference, platform, options, expected) => {
    expect(getComposerSendShortcutLabel(preference, platform, options)).toBe(expected);
  });

  it('defaults to Enter and treats the default as not customized', () => {
    expect(getComposerSendShortcutPreference()).toBe('enter');

    const { result } = renderHook(() => useComposerSendShortcutPreference());

    expect(result.current.preference).toBe('enter');
    expect(result.current.isCustomized).toBe(false);
  });

  it('only accepts valid non-default overrides from storage', () => {
    localStorage.setItem(KEY, 'modifier-enter');
    expect(getComposerSendShortcutPreference()).toBe('modifier-enter');

    _resetComposerSendShortcutPreferenceForTests();
    localStorage.setItem(KEY, 'smart');
    expect(getComposerSendShortcutPreference()).toBe('smart');

    _resetComposerSendShortcutPreferenceForTests();
    localStorage.setItem(KEY, 'enter');
    expect(getComposerSendShortcutPreference()).toBe('enter');

    _resetComposerSendShortcutPreferenceForTests();
    localStorage.setItem(KEY, 'garbage');
    expect(getComposerSendShortcutPreference()).toBe('enter');
  });

  it('persists non-default overrides and removes them when reset', () => {
    const { result } = renderHook(() => useComposerSendShortcutPreference());

    act(() => result.current.setPreference('smart'));
    expect(localStorage.getItem(KEY)).toBe('smart');
    expect(getComposerSendShortcutPreference()).toBe('smart');
    expect(result.current.isCustomized).toBe(true);

    act(() => result.current.setPreference('modifier-enter'));
    expect(localStorage.getItem(KEY)).toBe('modifier-enter');
    expect(getComposerSendShortcutPreference()).toBe('modifier-enter');
    expect(result.current.isCustomized).toBe(true);

    act(() => result.current.setPreference('enter'));
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(getComposerSendShortcutPreference()).toBe('enter');
    expect(result.current.isCustomized).toBe(false);
  });

  it.each(['smart', 'modifier-enter'] as const)(
    'keeps the Composer preference unchanged when Voice Input owns Cmd+Enter (%s)',
    (targetPreference) => {
      const settings = {
        ...getDefaultVoiceInputSettings('darwin'),
        shortcut: {
          trigger: 'keyboard' as const,
          code: 'Enter',
          key: 'Enter',
          modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false },
        },
      };
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: {
          platform: 'darwin',
          voiceInput: { getDataSnapshot: () => ({ settings }) },
        },
      });

      const { result } = renderHook(() => useComposerSendShortcutPreference());
      let updateResult: ReturnType<typeof result.current.setPreference> | undefined;

      act(() => {
        updateResult = result.current.setPreference(targetPreference);
      });

      expect(updateResult).toEqual({ ok: false, conflict: 'composer-voice-input' });
      expect(result.current.preference).toBe('enter');
      expect(localStorage.getItem(KEY)).toBeNull();
    },
  );

  it('updates mounted hooks when another renderer changes the preference', () => {
    const { result } = renderHook(() => useComposerSendShortcutPreference());

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: KEY,
          newValue: 'modifier-enter',
        }),
      );
    });

    expect(result.current.preference).toBe('modifier-enter');
    expect(result.current.isCustomized).toBe(true);
  });

  describe('resolveComposerEnterIntent', () => {
    const cases: Array<{
      name: string;
      preference: ComposerSendShortcutPreference;
      platform: string;
      turnRunning: boolean;
      event: KeyboardEvent;
      expected: 'queue' | 'steer' | 'native' | 'ignore' | null;
    }> = [
      {
        name: 'sends with plain Enter in Enter mode',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent(),
        expected: 'queue',
      },
      {
        name: 'steers with Cmd/Ctrl+Enter while a turn is running in Enter mode',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: true,
        event: enterEvent({ metaKey: true }),
        expected: 'steer',
      },
      {
        name: 'queues with Cmd/Ctrl+Enter while idle in Enter mode',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ ctrlKey: true }),
        expected: 'queue',
      },
      {
        name: 'uses native Enter for a newline in modifier-enter mode',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: true,
        event: enterEvent(),
        expected: 'native',
      },
      {
        name: 'queues with Cmd+Enter in modifier-enter mode on macOS',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: true,
        event: enterEvent({ metaKey: true }),
        expected: 'queue',
      },
      {
        name: 'queues with Ctrl+Enter in modifier-enter mode on macOS',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: true,
        event: enterEvent({ ctrlKey: true }),
        expected: 'queue',
      },
      {
        name: 'does not treat Win+Enter as the modifier shortcut on Windows',
        preference: 'modifier-enter',
        platform: 'win32',
        turnRunning: true,
        event: enterEvent({ metaKey: true }),
        expected: 'native',
      },
      {
        name: 'does not treat Meta+Enter as the modifier shortcut on Linux',
        preference: 'modifier-enter',
        platform: 'linux',
        turnRunning: true,
        event: enterEvent({ metaKey: true }),
        expected: 'native',
      },
      {
        name: 'ignores a repeated Enter send',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: true,
        event: enterEvent({ repeat: true }),
        expected: 'ignore',
      },
      {
        name: 'keeps a repeated plain Enter native in modifier-enter mode',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ repeat: true }),
        expected: 'native',
      },
      {
        name: 'ignores a repeated modifier Enter send in modifier-enter mode',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ metaKey: true, repeat: true }),
        expected: 'ignore',
      },
      {
        name: 'leaves IME composition to the native editor path',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ isComposing: true }),
        expected: 'native',
      },
      {
        name: 'ignores Shift+Enter so list and hard-break handling can run',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ shiftKey: true }),
        expected: null,
      },
      {
        name: 'ignores Alt+Enter so hard-break handling can run',
        preference: 'modifier-enter',
        platform: 'darwin',
        turnRunning: false,
        event: enterEvent({ altKey: true }),
        expected: null,
      },
      {
        name: 'ignores other keys',
        preference: 'enter',
        platform: 'darwin',
        turnRunning: false,
        event: new KeyboardEvent('keydown', { key: 'Escape' }),
        expected: null,
      },
    ];

    it.each(cases)('$name', ({ preference, platform, turnRunning, event, expected }) => {
      expect(resolveComposerEnterIntent(event, preference, { turnRunning, platform })).toBe(
        expected,
      );
    });
  });

  describe('resolveComposerEnterIntent with a follow-up default', () => {
    const cmd = { metaKey: true };
    const cases: Array<[ComposerSendShortcutPreference, 'queue' | 'steer', boolean, string, KeyboardEvent, string | null]> = [
      ['enter', 'queue', true, 'Enter', enterEvent(), 'queue'],
      ['enter', 'queue', true, 'Cmd+Enter', enterEvent(cmd), 'queue'],
      ['enter', 'steer', true, 'Enter', enterEvent(), 'steer'],
      ['enter', 'steer', true, 'Cmd+Enter', enterEvent(cmd), 'steer'],
      ['enter', 'steer', false, 'Enter (idle)', enterEvent(), 'queue'],
      ['enter', 'steer', false, 'Cmd+Enter (idle)', enterEvent(cmd), 'queue'],
      ['modifier-enter', 'queue', true, 'Enter', enterEvent(), 'native'],
      ['modifier-enter', 'queue', true, 'Cmd+Enter', enterEvent(cmd), 'queue'],
      ['modifier-enter', 'steer', true, 'Enter', enterEvent(), 'native'],
      ['modifier-enter', 'steer', true, 'Cmd+Enter', enterEvent(cmd), 'steer'],
      ['modifier-enter', 'steer', false, 'Cmd+Enter (idle)', enterEvent(cmd), 'queue'],
      ['modifier-enter', 'steer', true, 'Shift+Enter', enterEvent({ shiftKey: true }), null],
      ['modifier-enter', 'steer', true, 'Cmd+Shift+Enter', enterEvent({ metaKey: true, shiftKey: true }), null],
      ['enter', 'steer', true, 'IME Enter', enterEvent({ isComposing: true }), 'native'],
      ['enter', 'steer', true, 'repeated Enter', enterEvent({ repeat: true }), 'ignore'],
    ];

    it.each(cases)('%s / %s default, running=%s: %s', (preference, followUpBehavior, turnRunning, _label, event, expected) => {
      expect(
        resolveComposerEnterIntent(event, preference, { turnRunning, platform: 'darwin', followUpBehavior }),
      ).toBe(expected);
    });
  });

  // The Send button's delivery tip names modifier+Enter as the key for the other
  // mode; the key must deliver what the tip says, and only where the tip exists.
  describe('resolveComposerEnterIntent where one message can go either way', () => {
    const cmd = { metaKey: true };
    const cases: Array<[ComposerSendShortcutPreference, 'queue' | 'steer', boolean, string, KeyboardEvent, string | null]> = [
      ['enter', 'queue', true, 'Enter', enterEvent(), 'queue'],
      ['enter', 'queue', true, 'Cmd+Enter', enterEvent(cmd), 'steer'],
      ['enter', 'steer', true, 'Enter', enterEvent(), 'steer'],
      ['enter', 'steer', true, 'Cmd+Enter', enterEvent(cmd), 'queue'],
      ['enter', 'queue', false, 'Cmd+Enter (idle)', enterEvent(cmd), 'queue'],
      ['modifier-enter', 'queue', true, 'Cmd+Enter', enterEvent(cmd), 'queue'],
      ['modifier-enter', 'steer', true, 'Cmd+Enter', enterEvent(cmd), 'steer'],
      ['smart', 'queue', true, 'Cmd+Enter', enterEvent(cmd), 'queue'],
      ['smart', 'steer', true, 'Cmd+Enter', enterEvent(cmd), 'steer'],
      ['enter', 'queue', true, 'repeated Cmd+Enter', enterEvent({ metaKey: true, repeat: true }), 'ignore'],
    ];

    it.each(cases)('%s / %s default, running=%s: %s', (preference, followUpBehavior, turnRunning, _label, event, expected) => {
      expect(
        resolveComposerEnterIntent(event, preference, {
          turnRunning, platform: 'darwin', followUpBehavior, alternateOnModifier: true,
        }),
      ).toBe(expected);
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：resolveComposerEnterIntent 在任务空闲但队列暂停时，允许修饰键+Enter（及插话默认）返回 'steer'。
  // - Bug／规则依据：队列暂停（Stop 或停点）且任务空闲时，原先仅按 turnRunning 判据把 Cmd+Enter 归成 'queue'，导致插队消息落入暂停队列尾端不发。
  // - 现有覆盖缺口：此前用例只覆盖 turnRunning=true/false，未覆盖 idle + queuePaused=true 矩阵。
  // - 最小失败输入：turnRunning=false, queuePaused=true, enter 模式, queue 默认, 按 Cmd+Enter。
  // - tier：unit/jsdom。
  describe('resolveComposerEnterIntent while idle with a paused queue', () => {
    const cmd = { metaKey: true };
    const ctrl = { ctrlKey: true };
    const cases: Array<[
      ComposerSendShortcutPreference,
      'queue' | 'steer' | undefined,
      'darwin' | 'win32',
      string,
      KeyboardEvent,
      string | null,
    ]> = [
      ['enter', 'queue', 'darwin', 'Enter queues behind paused items', enterEvent(), 'queue'],
      ['enter', 'queue', 'darwin', 'Cmd+Enter steers past paused queue on macOS', enterEvent(cmd), 'steer'],
      ['enter', 'queue', 'win32', 'Ctrl+Enter steers past paused queue on Windows', enterEvent(ctrl), 'steer'],
      ['enter', 'steer', 'darwin', 'Enter honors steer default when queue is paused', enterEvent(), 'steer'],
      ['enter', 'steer', 'darwin', 'Cmd+Enter alternates to queue when steer is default', enterEvent(cmd), 'queue'],
      ['enter', undefined, 'darwin', 'legacy Cmd+Enter steers past paused queue', enterEvent(cmd), 'steer'],
      ['modifier-enter', 'steer', 'darwin', 'modifier-enter honors steer default when queue is paused', enterEvent(cmd), 'steer'],
      ['smart', 'steer', 'darwin', 'smart single-line honors steer default when queue is paused', enterEvent(), 'steer'],
    ];

    it.each(cases)('%s / %s (%s): %s', (preference, followUpBehavior, platform, _label, event, expected) => {
      expect(
        resolveComposerEnterIntent(event, preference, {
          turnRunning: false,
          queuePaused: true,
          platform,
          followUpBehavior,
          alternateOnModifier: true,
        }),
      ).toBe(expected);
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：resolveComposerEnterIntent 在 smart 模式下按单行/多行状态返回发送或原生换行意图。
  // - Bug／规则依据：三档智能发送模式需保证单行 Enter 发送、多行 Enter 换行且仅修饰键+Enter 发送，同时保持 repeat/IME/Shift/followUp 语义不退化。
  // - 现有覆盖缺口：此前 resolver 只覆盖 enter 与 modifier-enter，缺少 multiline 维度的状态矩阵。
  // - 最小失败输入：smart 模式下多行草稿按 Enter 或 repeat Enter，或运行中按 Cmd+Enter。
  // - tier：unit/jsdom。
  describe('resolveComposerEnterIntent in smart mode', () => {
    const cmd = { metaKey: true };
    const ctrl = { ctrlKey: true };
    const cases: Array<[boolean, 'darwin' | 'win32', boolean, 'queue' | 'steer' | undefined, string, KeyboardEvent, string | null]> = [
      [false, 'darwin', false, undefined, 'single-line Enter', enterEvent(), 'queue'],
      [false, 'darwin', false, undefined, 'single-line Cmd+Enter', enterEvent(cmd), 'queue'],
      [false, 'darwin', true, 'steer', 'single-line running Enter', enterEvent(), 'steer'],
      [false, 'darwin', true, 'steer', 'single-line running Cmd+Enter', enterEvent(cmd), 'steer'],
      [false, 'darwin', false, undefined, 'single-line repeated Enter', enterEvent({ repeat: true }), 'ignore'],
      [true, 'darwin', false, undefined, 'multiline Enter stays native', enterEvent(), 'native'],
      [true, 'darwin', true, 'steer', 'multiline running Enter stays native', enterEvent(), 'native'],
      [true, 'darwin', false, undefined, 'multiline Cmd+Enter sends', enterEvent(cmd), 'queue'],
      [true, 'darwin', false, undefined, 'multiline Ctrl+Enter sends on macOS', enterEvent(ctrl), 'queue'],
      [true, 'win32', false, undefined, 'multiline Win+Enter stays native on Windows', enterEvent(cmd), 'native'],
      [true, 'win32', false, undefined, 'multiline Ctrl+Enter sends on Windows', enterEvent(ctrl), 'queue'],
      [true, 'darwin', true, 'queue', 'multiline running Cmd+Enter queues', enterEvent(cmd), 'queue'],
      [true, 'darwin', true, 'steer', 'multiline running Cmd+Enter steers', enterEvent(cmd), 'steer'],
      [true, 'darwin', false, undefined, 'multiline repeated Enter stays native', enterEvent({ repeat: true }), 'native'],
      [true, 'darwin', false, undefined, 'multiline repeated Cmd+Enter ignored', enterEvent({ metaKey: true, repeat: true }), 'ignore'],
      [true, 'darwin', false, undefined, 'multiline IME Enter stays native', enterEvent({ isComposing: true }), 'native'],
      [true, 'darwin', false, undefined, 'multiline Shift+Enter defers', enterEvent({ shiftKey: true }), null],
    ];

    it.each(cases)(
      'multiline=%s (%s, running=%s, followUp=%s): %s',
      (multiline, platform, turnRunning, followUpBehavior, _label, event, expected) => {
        expect(
          resolveComposerEnterIntent(event, 'smart', {
            turnRunning,
            platform,
            followUpBehavior,
            alternateOnModifier: true,
            multiline,
          }),
        ).toBe(expected);
      },
    );
  });
});
