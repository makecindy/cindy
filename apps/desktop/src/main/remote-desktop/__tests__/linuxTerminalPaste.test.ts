import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopInput, RemoteClipboardContent } from '@cindy/device-link';

const h = vi.hoisted(() => ({
  boards: {
    clipboard: '',
    selection: '',
    html: '',
    rtf: '',
  },
  gnome: false,
  gnomeClipboard: '',
  gnomeTransfers: 0,
  gnomeWriteBaseline: 0,
  gnomeWrite: vi.fn(),
  gnomeRead: vi.fn(),
  gnomeStop: vi.fn(),
}));

vi.mock('electron', () => ({
  clipboard: {
    availableFormats: (type: 'clipboard' | 'selection' = 'clipboard') =>
      h.boards[type] ? ['text/plain'] : [],
    readText: (type: 'clipboard' | 'selection' = 'clipboard') => h.boards[type],
    readHTML: () => h.boards.html,
    readRTF: () => h.boards.rtf,
    readImage: () => ({ isEmpty: () => true }),
    write: (data: { text?: string; html?: string; rtf?: string }, type: 'clipboard' | 'selection' = 'clipboard') => {
      if (type === 'selection') {
        h.boards.selection = data.text ?? '';
        return;
      }
      h.boards.clipboard = data.text ?? '';
      h.boards.html = data.html ?? '';
      h.boards.rtf = data.rtf ?? '';
    },
    writeText: (text: string, type: 'clipboard' | 'selection' = 'clipboard') => {
      h.boards[type] = text;
    },
    clear: (type: 'clipboard' | 'selection' = 'clipboard') => {
      h.boards[type] = '';
      if (type === 'clipboard') {
        h.boards.html = '';
        h.boards.rtf = '';
      }
    },
    has: () => false,
  },
  nativeImage: {
    createEmpty: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ isEmpty: () => true }),
  },
  powerMonitor: {
    getSystemIdleState: () => 'active',
  },
}));

vi.mock('../linuxDisplay', () => ({
  linuxDisplaySocket: () => '/tmp/.X11-unix/X0',
  openLinuxX11Socket: async () => ({ current: async () => true }),
}));

vi.mock('../linuxDesktop', () => ({
  supportsLinuxLock: () => true,
}));

vi.mock('../linuxSessionLock', () => ({
  resolveLinuxGraphicalSession: async () => ({ kind: 'none' }),
  isLogindSessionUnlocked: async () => true,
  isLinuxDesktopUnlocked: async () => true,
}));

vi.mock('../linuxGnomeClipboard', () => ({
  gnomeClipboardReady: () => h.gnome,
  readGnomeClipboardSnapshot: h.gnomeRead,
  writeGnomeClipboard: h.gnomeWrite,
  stopGnomeClipboard: h.gnomeStop,
  readGnomeClipboardTransfers: async () => h.gnomeTransfers,
  waitGnomeClipboardTransfer: async (_timeoutMs: number, _current: () => boolean, after?: number) =>
    h.gnomeTransfers > (after ?? h.gnomeWriteBaseline),
}));

vi.mock('../inputHost', () => ({
  readDesktopSelection: async () => '',
  readDesktopClipboardVersion: async () => '1',
}));

import { transferDesktopClipboard, transferDesktopClipboardContent } from '../clipboard';

function createFakeLinuxApp(kind: 'terminal' | 'textbox' | 'unresponsive', clipboardSource: () => string, onClipboardRead?: () => void) {
  let shown = '';
  const held = new Set<string>();
  const input = vi.fn(async (events: DesktopInput[]) => {
    for (const event of events) {
      if (event.kind === 'release') {
        held.clear();
        continue;
      }
      if (event.kind !== 'key') continue;
      if (event.down) held.add(event.code);
      else held.delete(event.code);
      if (event.down && event.code === 'Insert' && held.has('ShiftLeft')) {
        const withCtrl = held.has('ControlLeft');
        if (kind === 'terminal') {
          if (withCtrl) {
            onClipboardRead?.();
            shown += clipboardSource();
          } else {
            shown += h.boards.selection;
          }
        } else if (kind === 'textbox' && !withCtrl) {
          onClipboardRead?.();
          shown += clipboardSource();
        }
      }
    }
    return true;
  });
  return { input, getShown: () => shown };
}

const realPlatform = process.platform;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  vi.stubEnv('DISPLAY', ':0');
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('XDG_SESSION_ID', '');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', '');
  h.boards.clipboard = '剪贴板原来的文字';
  h.boards.selection = '上一次用鼠标选中的内容';
  h.boards.html = '';
  h.boards.rtf = '';
  h.gnome = false;
  h.gnomeClipboard = '';
  h.gnomeTransfers = 0;
  h.gnomeWriteBaseline = 0;
  h.gnomeWrite.mockReset().mockImplementation(async (content: RemoteClipboardContent) => {
    h.gnomeClipboard = content.text || content.url || '';
    h.gnomeTransfers = 0;
    h.gnomeWriteBaseline = 0;
  });
  h.gnomeRead.mockReset().mockImplementation(async () => ({
    formats: h.gnomeClipboard ? ['text/plain;charset=utf-8'] : [],
    content: h.gnomeClipboard ? { text: h.gnomeClipboard } : {},
  }));
  h.gnomeStop.mockReset();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  vi.unstubAllEnvs();
});

describe('Linux terminal remote paste', () => {
  it('pastes the requested text into an X11 terminal via transferDesktopClipboard', async () => {
    const app = createFakeLinuxApp('terminal', () => h.boards.clipboard);
    await transferDesktopClipboard('paste', '要粘贴的文字', () => true, app.input);
    expect(app.getShown()).toBe('要粘贴的文字');
  });

  it('pastes the requested text into an X11 terminal via transferDesktopClipboardContent', async () => {
    const app = createFakeLinuxApp('terminal', () => h.boards.clipboard);
    await transferDesktopClipboardContent('paste', { text: '要粘贴的文字' }, () => true, app.input);
    expect(app.getShown()).toBe('要粘贴的文字');
  });

  it('keeps X11 textbox paste working and leaves PRIMARY untouched during sync', async () => {
    const textbox = createFakeLinuxApp('textbox', () => h.boards.clipboard);
    await transferDesktopClipboardContent('paste', { text: '浏览器文字' }, () => true, textbox.input);
    expect(textbox.getShown()).toBe('浏览器文字');

    h.boards.selection = '保留的选中文字';
    const syncInput = vi.fn().mockResolvedValue(true);
    await transferDesktopClipboardContent('paste', { text: '同步文字' }, () => true, syncInput, {
      sync: true,
    });
    expect(h.boards.clipboard).toBe('同步文字');
    expect(h.boards.selection).toBe('保留的选中文字');
    expect(syncInput).not.toHaveBeenCalled();
  });

  it('clears both CLIPBOARD and PRIMARY after an X11 transient paste', async () => {
    vi.useFakeTimers();
    try {
      const app = createFakeLinuxApp('terminal', () => h.boards.clipboard);
      const pending = transferDesktopClipboard('paste', '临时口令', () => true, app.input, {
        transient: true,
      });
      await vi.advanceTimersByTimeAsync(700);
      await pending;
      expect(app.getShown()).toBe('临时口令');
      expect(h.boards.clipboard).toBe('');
      expect(h.boards.selection).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('pastes into a GNOME terminal via Ctrl+Shift+Insert, falls back to Shift+Insert for textboxes, and fails when unread', async () => {
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    h.gnome = true;

    const terminal = createFakeLinuxApp('terminal', () => h.gnomeClipboard, () => {
      h.gnomeTransfers += 1;
    });
    await transferDesktopClipboardContent('paste', { text: '你好终端' }, () => true, terminal.input);
    expect(terminal.getShown()).toBe('你好终端');
    expect(terminal.input).toHaveBeenCalledTimes(2);

    const textbox = createFakeLinuxApp('textbox', () => h.gnomeClipboard, () => {
      h.gnomeTransfers += 1;
    });
    await transferDesktopClipboardContent('paste', { text: '你好文本框' }, () => true, textbox.input);
    expect(textbox.getShown()).toBe('你好文本框');
    expect(textbox.input).toHaveBeenCalledTimes(3);

    const unresponsive = createFakeLinuxApp('unresponsive', () => h.gnomeClipboard, () => {
      h.gnomeTransfers += 1;
    });
    await expect(
      transferDesktopClipboardContent('paste', { text: '无人读取' }, () => true, unresponsive.input),
    ).rejects.toThrow('DESKTOP_INPUT_UNAVAILABLE');
    expect(unresponsive.getShown()).toBe('');
    expect(unresponsive.input).toHaveBeenCalledTimes(3);
  });

  it('does not let a GNOME background read before Ctrl+Shift+Insert suppress the Shift+Insert fallback', async () => {
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    h.gnome = true;
    h.gnomeRead.mockImplementationOnce(async () => {
      h.gnomeTransfers += 1;
      return {
        formats: ['text/plain;charset=utf-8'],
        content: { text: h.gnomeClipboard },
      };
    });

    const textbox = createFakeLinuxApp('textbox', () => h.gnomeClipboard, () => {
      h.gnomeTransfers += 1;
    });
    await transferDesktopClipboardContent('paste', { text: '背景读取后粘贴' }, () => true, textbox.input);
    expect(textbox.getShown()).toBe('背景读取后粘贴');
    expect(textbox.input).toHaveBeenCalledTimes(3);
  });
});
