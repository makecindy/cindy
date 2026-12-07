import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  assertTrusted: vi.fn(),
  decodedSize: new Map<string, { width: number; height: number }>(),
}));

const CLEAN_PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452000000300000003008060000', 'hex'),
  Buffer.from('clean pixels'),
]);

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  nativeImage: {
    createFromDataURL: (url: string) => ({
      isEmpty: () => false,
      getSize: () => mocks.decodedSize.get(url) ?? { width: 48, height: 48 },
      toPNG: () => CLEAN_PNG,
    }),
  },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.assertTrusted }));
vi.mock('../../appSessionState.js', () => ({ getActiveAppSession: () => ({ dataOwnerId: 'user-1', generation: 3 }) }));

import { MENUBAR_DEVICE_ICON_PREFS_CHANNEL } from '../../../shared/menubarDeviceIcons';
import { menubarDeviceIconPrefs, resetMenubarDeviceIconPrefsForTests } from '../deviceIcons';
import { initMenubarDeviceIconPrefs } from '../deviceIconsIpc';

const OWNER = { dataOwnerId: 'user-1', generation: 3 };
const upload = (fill: string) => `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAw${fill.repeat(44)}`;
const mainContents = { id: 1 };
const onChange = vi.fn();

function handler() {
  const call = mocks.handle.mock.calls.find(([channel]) => channel === MENUBAR_DEVICE_ICON_PREFS_CHANNEL);
  return call![1] as (event: unknown, payload: unknown) => void;
}

function push(icons: Record<string, string>, sender: object = mainContents) {
  handler()({ sender }, { dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.generation, icons, cloudIds: [] });
}

beforeEach(() => {
  initMenubarDeviceIconPrefs({ getWindow: () => ({ webContents: mainContents }) as never, onChange });
});

afterEach(() => {
  resetMenubarDeviceIconPrefsForTests();
  mocks.handle.mockReset();
  mocks.assertTrusted.mockReset();
  mocks.decodedSize.clear();
  onChange.mockReset();
});

describe('menu bar device icon push', () => {
  it('accepts only the main window and refreshes the panel only when the choices change', () => {
    expect(() => push({ studio: 'rocket' }, { id: 2 })).toThrow(/PERMISSION_DENIED/);
    mocks.assertTrusted.mockImplementationOnce(() => {
      throw new Error('untrusted');
    });
    expect(() => push({ studio: 'rocket' })).toThrow('untrusted');
    expect(onChange).not.toHaveBeenCalled();
    expect(menubarDeviceIconPrefs(OWNER)).toBeNull();

    push({ studio: 'rocket' });
    push({ studio: 'rocket' });
    expect(onChange).toHaveBeenCalledOnce();
    expect(menubarDeviceIconPrefs(OWNER)?.icons.get('studio')).toBe('rocket');
  });

  it('passes on an uploaded picture only as a fresh 48×48 PNG, leaving out one it cannot read', () => {
    const photo = upload('A');
    const oversized = upload('B');
    mocks.decodedSize.set(oversized, { width: 64, height: 64 });
    push({ mini: photo, nas: oversized });

    const icons = menubarDeviceIconPrefs(OWNER)?.icons;
    expect(icons?.get('mini')).toBe(`data:image/png;base64,${CLEAN_PNG.toString('base64')}`);
    expect(icons?.get('mini')).not.toBe(photo);
    expect(icons?.has('nas')).toBe(false);
  });
});
