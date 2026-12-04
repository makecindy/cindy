import { describe, expect, it, vi } from 'vitest';
import { LinuxDesktopInput, type LinuxInputText } from '../linuxX11Input';

function fixture() {
  let activeWindow = '42';
  let current = true;
  const commands: string[][] = [];
  const texts: string[] = [];
  const command = vi.fn(async (args: string[], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    commands.push(args);
    if (args[0] === 'getactivewindow') return activeWindow;
    if (args[0] === 'getwindowpid') return '123';
    return '1280 800';
  });
  const insertText = vi.fn(async (request: LinuxInputText) => {
    await request.validate();
    texts.push(request.text);
  });
  const hold = vi.fn();
  const close = vi.fn(async () => {});
  const failure = vi.fn(() => {
    void input.stop();
  });
  const input = new LinuxDesktopInput(
    { current: async () => current, command, insertText, hold, close },
    failure,
  );
  return {
    input,
    command,
    commands,
    texts,
    insertText,
    hold,
    close,
    failure,
    focus: (window: string) => {
      activeWindow = window;
    },
    disconnect: () => {
      current = false;
    },
  };
}

describe('Linux desktop input', () => {
  it('batches native coordinates, button edges, shortcuts and scroll without a shell', async () => {
    const test = fixture();
    test.input.input([
      { kind: 'move', x: 20, y: 30 },
      { kind: 'button', x: 20, y: 30, button: 0, down: true },
      { kind: 'move', x: 100, y: 80 },
      { kind: 'button', x: 100, y: 80, button: 0, down: false },
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'KeyA', down: true },
      { kind: 'key', code: 'KeyA', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
      { kind: 'scroll', dx: -80, dy: 40 },
    ]);
    await test.input.settled();
    expect(test.commands).toEqual([
      [
        'mousemove',
        '20',
        '30',
        'mousemove',
        '20',
        '30',
        'mousedown',
        '1',
        'mousemove',
        '100',
        '80',
        'mousemove',
        '100',
        '80',
        'mouseup',
        '1',
        'keydown',
        'Control_L',
        'keydown',
        'a',
        'keyup',
        'a',
        'keyup',
        'Control_L',
        'click',
        '--repeat',
        '2',
        '--delay',
        '0',
        '6',
        'click',
        '--repeat',
        '1',
        '--delay',
        '0',
        '5',
      ],
    ]);
    expect(test.hold).toHaveBeenCalledWith(['Control_L', 'a'], [1]);
    expect(test.hold).toHaveBeenLastCalledWith([], []);
    await test.input.stop();
  });

  it.each(['A'.repeat(4096), '中'.repeat(4096), '中文Ab😀'.repeat(682) + '\n'])(
    'inserts long committed text as one operation',
    async (text) => {
      const test = fixture();
      test.input.input([{ kind: 'text', text }]);
      await test.input.settled();
      expect(test.texts).toEqual([text]);
      expect(test.insertText).toHaveBeenCalledOnce();
      expect(
        test.commands.every((command) => ['getactivewindow', 'getwindowpid'].includes(command[0])),
      ).toBe(true);
      expect(JSON.stringify(test.commands)).not.toContain(text);
      expect(test.failure).not.toHaveBeenCalled();
      await test.input.stop();
    },
  );

  it('preserves ordering around text and waits for cleanup before releasing its owner', async () => {
    const test = fixture();
    let finish!: () => void;
    test.insertText.mockImplementation(async (request) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await request.validate();
    });
    test.input.input([
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'text', text: 'secret' },
      { kind: 'move', x: 12, y: 23 },
    ]);
    await vi.waitFor(() => expect(test.insertText).toHaveBeenCalledOnce());
    const stopped = test.input.stop();
    expect(test.close).not.toHaveBeenCalled();
    finish();
    await stopped;
    expect(test.commands).toContainEqual(['keyup', 'Control_L']);
    expect(test.commands).not.toContainEqual(['mousemove', '12', '23']);
    expect(test.failure).not.toHaveBeenCalled();
    expect(test.close).toHaveBeenCalledOnce();
  });

  it('does not retarget or retry text after the focused window changes', async () => {
    const test = fixture();
    test.insertText.mockImplementation(async (request) => {
      test.focus('99');
      await request.validate();
    });
    test.input.input([
      { kind: 'text', text: 'private' },
      { kind: 'move', x: 3, y: 4 },
    ]);
    await test.input.settled();
    await test.input.stop();
    expect(test.insertText).toHaveBeenCalledOnce();
    expect(test.failure).toHaveBeenCalledOnce();
    expect(test.commands).not.toContainEqual(['mousemove', '3', '4']);
  });

  it('never sends a release or replays queued input into a replacement Xvfb', async () => {
    const test = fixture();
    test.input.input([{ kind: 'button', x: 1, y: 2, button: 2, down: true }]);
    await test.input.settled();
    const before = test.commands.length;
    test.disconnect();
    test.input.input([]);
    await test.input.settled();
    await test.input.stop();
    expect(test.commands).toHaveLength(before);
    expect(test.failure).toHaveBeenCalledOnce();
    expect(test.close).toHaveBeenCalledOnce();
    expect(() => test.input.input([{ kind: 'move', x: 1, y: 2 }])).toThrow('EXPIRED');
  });

  it('releases possibly dispatched edges after a native command fails', async () => {
    const test = fixture();
    test.command.mockRejectedValueOnce(new Error('untrusted stdout'));
    test.input.input([
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'ShiftLeft', down: false },
    ]);
    await test.input.settled();
    await test.input.stop();
    expect(test.commands).toContainEqual(['keyup', 'Shift_L']);
    expect(test.failure).toHaveBeenCalledOnce();
  });

  it.each(['\ud83d', '\ude00', '\u0000', 'x'.repeat(4097)])(
    'rejects invalid committed text without partial delivery',
    async (text) => {
      const test = fixture();
      test.input.input([{ kind: 'text', text }]);
      await test.input.settled();
      await test.input.stop();
      expect(test.insertText).not.toHaveBeenCalled();
      expect(test.failure).toHaveBeenCalledOnce();
    },
  );

  it('rejects control characters but preserves committed tabs and newlines', async () => {
    for (const point of [...Array.from({ length: 32 }, (_, index) => index), 127]) {
      const test = fixture();
      const text = `before${String.fromCharCode(point)}after`;
      test.input.input([{ kind: 'text', text }]);
      await test.input.settled();
      await test.input.stop();
      if (point === 9 || point === 10) {
        expect(test.texts).toEqual([text]);
        expect(test.failure).not.toHaveBeenCalled();
      } else {
        expect(test.insertText).not.toHaveBeenCalled();
        expect(test.failure).toHaveBeenCalledOnce();
      }
    }
  });

  it('bounds queued text while a delivery is in flight', async () => {
    const test = fixture();
    test.input.input(
      Array.from({ length: 3 }, () => ({ kind: 'text' as const, text: '中'.repeat(4096) })),
    );
    await test.input.stop();
    expect(test.failure).toHaveBeenCalledOnce();
    expect(test.insertText).not.toHaveBeenCalled();
  });
});

it('converts scaled Electron display bounds to X11 pixel bounds for RandR', async () => {
  const { x11PhysicalBounds, resolveX11PhysicalBounds } = await import('../linuxInput');
  const displays = [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { id: 2, scaleFactor: 2, bounds: { x: 960, y: 0, width: 1920, height: 1080 } },
  ];
  expect(x11PhysicalBounds(displays, '2')).toEqual({ x: 1920, y: 0, width: 3840, height: 2160 });
  // Without RandR outputs, mixed-DPI sync conversion remains fail-closed.
  expect(() =>
    x11PhysicalBounds([displays[0], { ...displays[1], scaleFactor: 1 }], '2'),
  ).toThrow('DESKTOP_INPUT_UNSUPPORTED');

  // 依据：B9 混合 DPI 多屏必须使用 RandR 物理像素坐标，不再一刀切拒绝；但无法唯一映射时仍 fail-closed。
  // 覆盖缺口：已有测试只验证混合 DPI 抛错。最小失败输入：1x + 2x、同分辨率异 DPI、小数缩放、底对齐与歧义重叠布局。
  // tier: unit。
  const mixedAbutted = [
    { id: 1, scaleFactor: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
    { id: 2, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  ];
  const randrMixed = [
    { name: 'HDMI-1', primary: false, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { name: 'eDP-1', primary: true, bounds: { x: 1920, y: 0, width: 3840, height: 2160 } },
  ];
  await expect(
    resolveX11PhysicalBounds(mixedAbutted, '2', {
      primaryDisplayId: 2,
      readOutputs: async () => randrMixed,
    }),
  ).resolves.toEqual({ x: 1920, y: 0, width: 3840, height: 2160 });
  await expect(
    resolveX11PhysicalBounds(mixedAbutted, '1', {
      primaryDisplayId: 2,
      readOutputs: async () => randrMixed,
    }),
  ).resolves.toEqual({ x: 0, y: 0, width: 1920, height: 1080 });

  // Review P1 (#14379): never infer identity from DIP origin/center order.
  // Two identical physical resolutions without connector label or primary must fail closed;
  // when distinguished by exact connector label or primary, they resolve uniquely.
  const sameResMixed = [
    { id: 10, scaleFactor: 1, bounds: { x: 0, y: 0, width: 3840, height: 2160 } },
    { id: 20, scaleFactor: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const randrSameRes = [
    { name: 'DP-1', primary: false, bounds: { x: 0, y: 0, width: 3840, height: 2160 } },
    { name: 'DP-2', primary: false, bounds: { x: 3840, y: 0, width: 3840, height: 2160 } },
  ];
  await expect(
    resolveX11PhysicalBounds(sameResMixed, '20', { readOutputs: async () => randrSameRes }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
  await expect(
    resolveX11PhysicalBounds(
      [
        { ...sameResMixed[0], label: 'DP-1' },
        { ...sameResMixed[1], label: 'DP-2' },
      ],
      '20',
      { readOutputs: async () => randrSameRes },
    ),
  ).resolves.toEqual({ x: 3840, y: 0, width: 3840, height: 2160 });
  await expect(
    resolveX11PhysicalBounds(sameResMixed, '20', {
      primaryDisplayId: 20,
      readOutputs: async () => [randrSameRes[0], { ...randrSameRes[1], primary: true }],
    }),
  ).resolves.toEqual({ x: 3840, y: 0, width: 3840, height: 2160 });

  // Review P1 (#14379) Codex counterexample: 3-monitor mixed-DPI layout whose scaled
  // DIP origins invert relative to RandR physical x order, with non-connector labels.
  // Inferring identity from DIP order would inject input into the wrong monitor.
  // Must fail closed when ambiguous, and resolve accurately when connector labels match.
  // Tier: unit.
  const threeMonitorReversedDip = [
    { id: 101, scaleFactor: 2, label: 'Built-in Retina', bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    // DIP origin of id=103 is left of id=102 (reversed vs RandR DP-2 @ 3840 and DP-3 @ 5760).
    { id: 102, scaleFactor: 1, label: 'Studio Left', bounds: { x: 3840, y: 0, width: 1920, height: 1080 } },
    { id: 103, scaleFactor: 1, label: 'Studio Right', bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const randrThreeMonitor = [
    { name: 'eDP-1', primary: true, bounds: { x: 0, y: 0, width: 3840, height: 2160 } },
    { name: 'DP-2', primary: false, bounds: { x: 3840, y: 0, width: 1920, height: 1080 } },
    { name: 'DP-3', primary: false, bounds: { x: 5760, y: 0, width: 1920, height: 1080 } },
  ];
  // Distinct physical size + primary still uniquely identifies eDP-1.
  await expect(
    resolveX11PhysicalBounds(threeMonitorReversedDip, '101', {
      primaryDisplayId: 101,
      readOutputs: async () => randrThreeMonitor,
    }),
  ).resolves.toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
  // Ambiguous non-primary 1920x1080 pair with non-connector labels must reject (never guess by DIP order).
  await expect(
    resolveX11PhysicalBounds(threeMonitorReversedDip, '102', {
      primaryDisplayId: 101,
      readOutputs: async () => randrThreeMonitor,
    }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
  await expect(
    resolveX11PhysicalBounds(threeMonitorReversedDip, '103', {
      primaryDisplayId: 101,
      readOutputs: async () => randrThreeMonitor,
    }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
  // Exact connector labels still map correctly even when DIP origins are reversed.
  const threeMonitorLabeled = [
    { ...threeMonitorReversedDip[0], label: 'eDP-1' },
    { ...threeMonitorReversedDip[1], label: 'DP-2' },
    { ...threeMonitorReversedDip[2], label: 'DP-3' },
  ];
  await expect(
    resolveX11PhysicalBounds(threeMonitorLabeled, '102', {
      primaryDisplayId: 101,
      readOutputs: async () => randrThreeMonitor,
    }),
  ).resolves.toEqual({ x: 3840, y: 0, width: 1920, height: 1080 });
  await expect(
    resolveX11PhysicalBounds(threeMonitorLabeled, '103', {
      primaryDisplayId: 101,
      readOutputs: async () => randrThreeMonitor,
    }),
  ).resolves.toEqual({ x: 5760, y: 0, width: 1920, height: 1080 });

  // Fractional scaling rounding + bottom-aligned different heights.
  const fractionalMixed = [
    { id: 30, scaleFactor: 1.25, bounds: { x: 0, y: 0, width: 1093, height: 614 } },
    { id: 31, scaleFactor: 2, bounds: { x: 1093, y: 0, width: 1920, height: 1080 } },
  ];
  const randrFractional = [
    { name: 'HDMI-1', primary: false, bounds: { x: 0, y: 1392, width: 1366, height: 768 } },
    { name: 'DP-1', primary: true, bounds: { x: 1366, y: 0, width: 3840, height: 2160 } },
  ];
  await expect(
    resolveX11PhysicalBounds(fractionalMixed, '30', {
      primaryDisplayId: 31,
      readOutputs: async () => randrFractional,
    }),
  ).resolves.toEqual({ x: 0, y: 1392, width: 1366, height: 768 });

  // Fail closed when RandR is unavailable or output count mismatches.
  await expect(
    resolveX11PhysicalBounds(mixedAbutted, '2', {
      readOutputs: async () => {
        throw new Error('xrandr unavailable');
      },
    }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
  await expect(
    resolveX11PhysicalBounds(mixedAbutted, '2', { readOutputs: async () => [randrMixed[0]] }),
  ).rejects.toThrow('DESKTOP_INPUT_UNSUPPORTED');
});
