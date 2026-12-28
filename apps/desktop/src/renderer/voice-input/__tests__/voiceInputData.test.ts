import { describe, expect, it } from 'vitest';

import {
  createVoiceGlobalShortcutSupportedArgument,
  createVoiceInputShortcutFromMacNativeKeys,
  getDefaultVoiceInputSettings,
  isLinuxX11GlobalVoiceSupported,
  isVoiceInputBareFunctionKeyShortcut,
  isVoiceInputMacNativeKeyboardShortcutPressed,
  isVoiceInputMacNativeKeyboardShortcutTargetDown,
  isVoiceInputModifierShortcut,
  normalizeVoiceInputSettings,
  normalizeVoiceInputShortcut,
  readVoiceGlobalShortcutSupportedFromArgv,
  supportsGlobalVoiceShortcut,
  voiceInputShortcutNeedsLinuxX11NativeListener,
  voiceInputShortcutNeedsMacNativeListener,
  voiceInputShortcutNeedsWindowsNativeListener,
} from '../../../shared/voiceInputData';
import { resolveBrowserVoiceInputLanguage } from '../refinementContextBuilder';
import {
  createVoiceInputModifierShortcut,
  createVoiceInputShortcutFromEvent,
  getVoiceInputBareModifierCodeFromEvent,
} from '../shortcut';

describe('voice input language defaults', () => {
  it('defaults Global to auto and Mainland China to Simplified Chinese', () => {
    expect(getDefaultVoiceInputSettings('darwin', 'global').language).toBe('auto');
    expect(getDefaultVoiceInputSettings('darwin', 'cn').language).toBe('zh-CN');
    expect(getDefaultVoiceInputSettings('darwin', 'dev').language).toBe('auto');
  });

  it('persists a dictation language that is not a UI locale and passes it to recognition as-is', () => {
    expect(normalizeVoiceInputSettings({ language: 'es' }, 'darwin', 'global').language).toBe('es');
    expect(normalizeVoiceInputSettings({ language: 'th' }, 'darwin', 'global').language).toBe('th');
    expect(normalizeVoiceInputSettings({ language: 'xx' }, 'darwin', 'global').language).toBe('auto');
    expect(resolveBrowserVoiceInputLanguage('es')).toBe('es');
  });

  it('keeps an explicit language instead of replacing it with the region default', () => {
    expect(normalizeVoiceInputSettings({ language: 'en' }, 'darwin', 'cn').language).toBe('en');
    expect(normalizeVoiceInputSettings({ language: 'auto' }, 'darwin', 'cn').language).toBe('auto');
    expect(normalizeVoiceInputSettings({}, 'darwin', 'cn').language).toBe('zh-CN');
  });
});

describe('voice input shortcut normalization', () => {
  it('keeps legacy keyboard shortcuts compatible', () => {
    expect(normalizeVoiceInputShortcut({
      code: 'Space',
      key: ' ',
      modifiers: {
        meta: false,
        ctrl: true,
        alt: false,
        shift: true,
        fn: false,
      },
    })).toEqual({
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: {
        meta: false,
        ctrl: true,
        alt: false,
        shift: true,
        fn: false,
      },
    });
  });

  it('normalizes legacy shortcuts without function modifiers', () => {
    expect(normalizeVoiceInputShortcut({
      trigger: 'keyboard',
      code: 'Digit1',
      key: '1',
      modifiers: {
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      },
    })?.modifiers.fn).toBe(false);
  });

  it('normalizes modifier-only shortcuts without keyboard modifiers', () => {
    const shortcut = normalizeVoiceInputShortcut({
      trigger: 'modifier',
      code: 'MetaLeft',
      key: 'MetaLeft',
      modifiers: {
        meta: true,
        ctrl: true,
        alt: true,
        shift: true,
      },
    });

    expect(shortcut).toEqual({
      trigger: 'modifier',
      code: 'MetaLeft',
      key: 'MetaLeft',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false,
      },
    });
    expect(isVoiceInputModifierShortcut(shortcut)).toBe(true);
  });

  it('rejects unsupported modifier-only shortcut codes', () => {
    expect(normalizeVoiceInputShortcut({
      trigger: 'modifier',
      code: 'ShiftLeft',
      key: 'ShiftLeft',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false,
      },
    })).toBeNull();
  });
});

describe('voice input shortcut recording helpers', () => {
  it('preserves normal keyboard combinations with modifier keys', () => {
    expect(createVoiceInputShortcutFromEvent({
      code: 'Digit1',
      key: '1',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    } as KeyboardEvent)).toEqual({
      trigger: 'keyboard',
      code: 'Digit1',
      key: '1',
      modifiers: {
        meta: true,
        ctrl: false,
        alt: false,
        shift: true,
        fn: false,
      },
    });
  });

  it('detects bare modifier events separately from keyboard combinations', () => {
    const event = {
      code: 'MetaRight',
      key: 'Meta',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    } as KeyboardEvent;

    expect(getVoiceInputBareModifierCodeFromEvent(event)).toBe('MetaRight');
    expect(createVoiceInputModifierShortcut('MetaRight')).toEqual({
      trigger: 'modifier',
      code: 'MetaRight',
      key: 'MetaRight',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false,
      },
    });
  });

  it('creates macOS native Fn keyboard shortcuts from key snapshots', () => {
    expect(createVoiceInputShortcutFromMacNativeKeys(['Fn', 'KeyCode:18'])).toEqual({
      trigger: 'keyboard',
      code: 'Digit1',
      key: '1',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: true,
      },
    });

    expect(createVoiceInputShortcutFromMacNativeKeys(['Fn', 'ShiftLeft', 'KeyCode:18'])).toEqual({
      trigger: 'keyboard',
      code: 'Digit1',
      key: '1',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: true,
        fn: true,
      },
    });
  });

  it('matches macOS native Fn keyboard shortcuts exactly', () => {
    const shortcut = createVoiceInputShortcutFromMacNativeKeys(['Fn', 'ShiftLeft', 'KeyCode:18']);
    expect(shortcut).not.toBeNull();
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Fn', 'ShiftRight', 'KeyCode:18'], shortcut!)).toBe(true);
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['ShiftRight', 'KeyCode:18'], shortcut!)).toBe(false);
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Fn', 'KeyCode:18'], shortcut!)).toBe(false);
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Fn', 'ShiftRight', 'KeyCode:19'], shortcut!)).toBe(false);
  });

  it('routes standalone F1-F24 shortcuts through native press/release listeners', () => {
    const shortcut = normalizeVoiceInputShortcut({
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: {
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false,
      },
    });

    expect(shortcut).not.toBeNull();
    expect(isVoiceInputBareFunctionKeyShortcut(shortcut)).toBe(true);
    expect(voiceInputShortcutNeedsMacNativeListener(shortcut, 'darwin')).toBe(true);
    expect(voiceInputShortcutNeedsMacNativeListener(shortcut, 'win32')).toBe(false);
    expect(voiceInputShortcutNeedsWindowsNativeListener(shortcut, 'win32')).toBe(true);
    expect(
      voiceInputShortcutNeedsLinuxX11NativeListener(shortcut, 'linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
      }),
    ).toBe(true);
    expect(
      voiceInputShortcutNeedsLinuxX11NativeListener(shortcut, 'linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'wayland',
        WAYLAND_DISPLAY: 'wayland-0',
      }),
    ).toBe(false);
    expect(voiceInputShortcutNeedsLinuxX11NativeListener(shortcut, 'win32', { DISPLAY: ':0' })).toBe(
      false,
    );
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Function:F16'], shortcut!)).toBe(true);
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Fn', 'Function:F16'], shortcut!)).toBe(
      false,
    );
    expect(
      isVoiceInputMacNativeKeyboardShortcutPressed(['ShiftLeft', 'Function:F16'], shortcut!),
    ).toBe(false);
    expect(
      isVoiceInputMacNativeKeyboardShortcutTargetDown(['ShiftLeft', 'Function:F16'], shortcut!),
    ).toBe(true);
    expect(isVoiceInputMacNativeKeyboardShortcutTargetDown(['Function:F15'], shortcut!)).toBe(
      false,
    );

    const f24 = normalizeVoiceInputShortcut({
      trigger: 'keyboard',
      code: 'F24',
      key: 'F24',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    });
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['Function:F24'], f24!)).toBe(true);

    const ctrlF24 = { ...f24!, modifiers: { ...f24!.modifiers, ctrl: true } };
    expect(voiceInputShortcutNeedsMacNativeListener(ctrlF24, 'darwin')).toBe(true);
    expect(isVoiceInputMacNativeKeyboardShortcutPressed(['ControlRight', 'Function:F24'], ctrlF24)).toBe(true);

    const modified = normalizeVoiceInputShortcut({
      trigger: 'keyboard',
      code: 'F16',
      key: 'F16',
      modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false },
    });
    expect(isVoiceInputBareFunctionKeyShortcut(modified)).toBe(false);
    expect(voiceInputShortcutNeedsMacNativeListener(modified, 'darwin')).toBe(false);
    expect(voiceInputShortcutNeedsWindowsNativeListener(modified, 'win32')).toBe(true);
    expect(
      voiceInputShortcutNeedsLinuxX11NativeListener(modified, 'linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
      }),
    ).toBe(false);
  });

  it.each([
    { label: 'Linux X11 session', platform: 'linux', env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }, x11: true, supported: true },
    { label: 'Linux X11 without XDG_SESSION_TYPE', platform: 'linux', env: { DISPLAY: ':147' }, x11: true, supported: true },
    { label: 'Linux Wayland session', platform: 'linux', env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }, x11: false, supported: false },
    { label: 'Linux XWayland via WAYLAND_DISPLAY', platform: 'linux', env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, x11: false, supported: false },
    { label: 'Linux Wayland via WAYLAND_SOCKET', platform: 'linux', env: { DISPLAY: ':0', WAYLAND_SOCKET: '3' }, x11: false, supported: false },
    { label: 'Linux XWayland via XWAYLAND_DISPLAY', platform: 'linux', env: { DISPLAY: ':0', XWAYLAND_DISPLAY: ':0' }, x11: false, supported: false },
    { label: 'Linux headless (no DISPLAY)', platform: 'linux', env: {}, x11: false, supported: false },
    { label: 'macOS', platform: 'darwin', env: {}, x11: false, supported: true },
    { label: 'Windows', platform: 'win32', env: {}, x11: false, supported: true },
  ])('detects global voice shortcut support for $label', ({ platform, env, x11, supported }) => {
    expect(isLinuxX11GlobalVoiceSupported(platform, env)).toBe(x11);
    expect(supportsGlobalVoiceShortcut(platform, env)).toBe(supported);
  });

  it('defaults Linux X11 shortcut to Ctrl+Shift+Space and preserves saved Linux shortcuts across normalization', () => {
    const x11Default = getDefaultVoiceInputSettings('linux', 'global', { linuxX11Supported: true }).shortcut;
    expect(x11Default).toEqual({
      trigger: 'keyboard',
      code: 'Space',
      key: ' ',
      modifiers: { meta: false, ctrl: true, alt: false, shift: true, fn: false },
    });
    expect(getDefaultVoiceInputSettings('linux', 'global', { linuxX11Supported: false }).shortcut).toBeNull();

    const custom = {
      trigger: 'keyboard' as const,
      code: 'KeyD',
      key: 'd',
      modifiers: { meta: false, ctrl: true, alt: true, shift: false, fn: false },
    };
    expect(normalizeVoiceInputSettings({ shortcut: custom }, 'linux', 'global', { linuxX11Supported: true }).shortcut).toEqual(custom);
    expect(normalizeVoiceInputSettings({ shortcut: custom }, 'linux', 'global', { linuxX11Supported: false }).shortcut).toEqual(custom);
    expect(normalizeVoiceInputSettings({ shortcut: null }, 'linux', 'global', { linuxX11Supported: true }).shortcut).toBeNull();
  });

  it('round-trips main additionalArguments flag into preload argv reader with fail-closed Linux defaults', () => {
    const x11Arg = createVoiceGlobalShortcutSupportedArgument(
      supportsGlobalVoiceShortcut('linux', { DISPLAY: ':160', XDG_SESSION_TYPE: 'x11' }),
    );
    const waylandArg = createVoiceGlobalShortcutSupportedArgument(
      supportsGlobalVoiceShortcut('linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'wayland',
        WAYLAND_DISPLAY: 'wayland-0',
      }),
    );
    expect(x11Arg).toBe('--cindy-voice-global-shortcut-supported=1');
    expect(waylandArg).toBe('--cindy-voice-global-shortcut-supported=0');

    expect(readVoiceGlobalShortcutSupportedFromArgv(['--unrelated=1', x11Arg], 'linux')).toBe(true);
    expect(readVoiceGlobalShortcutSupportedFromArgv(['--unrelated=1', waylandArg], 'linux')).toBe(false);
    expect(readVoiceGlobalShortcutSupportedFromArgv([], 'linux')).toBe(false);
    expect(readVoiceGlobalShortcutSupportedFromArgv(['--cindy-voice-global-shortcut-supported=yes'], 'linux')).toBe(false);
    expect(readVoiceGlobalShortcutSupportedFromArgv([], 'darwin')).toBe(true);
    expect(readVoiceGlobalShortcutSupportedFromArgv([], 'win32')).toBe(true);
    expect(readVoiceGlobalShortcutSupportedFromArgv([x11Arg, waylandArg], 'linux')).toBe(false);
    expect(readVoiceGlobalShortcutSupportedFromArgv([waylandArg, x11Arg], 'linux')).toBe(true);
  });
});
