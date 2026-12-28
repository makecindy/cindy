import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', () => ({
  execFile: (
    _binary: string,
    args: string[],
    _options: unknown,
    done: (error: Error | null, out: string) => void,
  ) => ({
    stdin: {
      on: vi.fn(),
      end: (input: string) => {
        try {
          done(null, h.run(args.at(-1), input));
        } catch (error) {
          done(error as Error, '');
        }
      },
    },
  }),
}));

const platform = process.platform;
beforeEach(() => {
  vi.resetModules();
  h.run.mockReset();
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
});

async function load(value: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value });
  return import('../fileClipboardCore');
}

function pasteboard(beforeClear = () => {}) {
  const state = { count: 7, content: 'synced' };
  const board = {
    get changeCount() {
      return state.count;
    },
    get clearContents() {
      beforeClear();
      state.content = '';
      return ++state.count;
    },
  };
  h.run.mockImplementation((script: string, input: string) => {
    const bridge = {
      NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: input } },
      NSString: { alloc: { initWithDataEncoding: (raw: string) => raw } },
      NSPasteboard: { generalPasteboard: board },
    };
    return new Function('ObjC', '$', `${script}; return run()`)(
      { import: vi.fn(), unwrap: (value: unknown) => value },
      bridge,
    );
  });
  return state;
}

it('clears the macOS clipboard and takes the new version from the same call', async () => {
  const state = pasteboard();
  const { clearClipboardVersion } = await load('darwin');
  await expect(clearClipboardVersion('7', () => {})).resolves.toBe('8');
  expect(state).toEqual({ count: 8, content: '' });
});

it('keeps content that replaced the synced copy before the macOS script ran', async () => {
  const state = pasteboard();
  Object.assign(state, { count: 8, content: 'newer' });
  const { clearClipboardVersion } = await load('darwin');
  await expect(clearClipboardVersion('7', () => {})).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  expect(state).toEqual({ count: 8, content: 'newer' });
});

it('does not report success when a copy lands inside the remaining macOS gap', async () => {
  const state = pasteboard(() => state.count++);
  const { clearClipboardVersion } = await load('darwin');
  await expect(clearClipboardVersion('7', () => {})).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
});

it.each([
  ['{"version":"","paths":[],"cleared":false}', null],
  ['{"version":"8","paths":[]}', null],
  ['{"version":"8","paths":[],"cleared":true}', '8'],
])('accepts a Windows clear only with its own receipt: %s', async (reply, version) => {
  h.run.mockReturnValue(reply);
  const { clearClipboardVersion } = await load('win32');
  const result = clearClipboardVersion('7', () => {});
  if (version) await expect(result).resolves.toBe(version);
  else await expect(result).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');
  expect(JSON.parse(h.run.mock.calls[0][1])).toEqual({ version: '7', clear: true });
});

it('compares the Windows version only while the clipboard is held open', async () => {
  h.run.mockReturnValue('{"version":"8","paths":[],"cleared":true}');
  const { clearClipboardVersion } = await load('win32');
  await clearClipboardVersion('7', () => {});
  const script: string = h.run.mock.calls[0][0];
  const body = script.slice(script.indexOf('public static string Clear('));
  const steps = ['!OpenClipboard(', '!= expected', '!EmptyClipboard()', 'CloseClipboard()'].map(
    (step) => body.indexOf(step),
  );
  expect(steps).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
});
