import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { addRepresentation, icon } = vi.hoisted(() => {
  const addRepresentation = vi.fn();
  return { addRepresentation, icon: { addRepresentation } };
});
vi.mock('electron', () => ({ nativeImage: { createEmpty: () => icon } }));

import {
  createWindowsBadgeIcon,
  createWindowsBadgeRenderer,
  type WindowsBadgeRenderChildLike,
} from '../windowsBadgeIcon';
import type { WindowsBadgeRenderRequest } from '../windowsBadgeRenderProtocol';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function fakePng(tag: string): Uint8Array {
  return Uint8Array.from([...PNG_SIGNATURE, ...Buffer.from(tag)]);
}

class FakeChild extends EventEmitter implements WindowsBadgeRenderChildLike {
  readonly requests: WindowsBadgeRenderRequest[] = [];
  readonly kill = vi.fn(() => true);
  constructor(private readonly reply: 'echo' | 'silent' = 'echo') {
    super();
  }
  postMessage(message: unknown): void {
    const request = message as WindowsBadgeRenderRequest;
    this.requests.push(request);
    if (this.reply !== 'echo') return;
    queueMicrotask(() =>
      this.emit('message', {
        kind: 'result',
        id: request.id,
        ok: true,
        pngs: request.scaleFactors.map((scale) => fakePng(`${request.label}@${scale}`)),
      }),
    );
  }
}

function tagOf(png: Buffer | undefined): string {
  return png ? png.subarray(PNG_SIGNATURE.length).toString() : '';
}

afterEach(() => {
  vi.useRealTimers();
  addRepresentation.mockClear();
});

describe('isolated Windows badge renderer client', () => {
  it('renders in a child process, kills it after the reply and serves repeats from cache', async () => {
    const children: FakeChild[] = [];
    const renderer = createWindowsBadgeRenderer({
      fork: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
    });

    expect(renderer.cached(3, [1, 2])).toBeNull();
    const images = await renderer.render(3, [1, 2, 1]);
    expect(children).toHaveLength(1);
    expect(children[0].requests[0]).toMatchObject({
      kind: 'render',
      label: '3',
      scaleFactors: [1, 2],
    });
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    expect(tagOf(images.get(1))).toBe('3@1');
    expect(tagOf(images.get(2))).toBe('3@2');

    expect(tagOf(renderer.cached(3, [2, 1])?.get(2))).toBe('3@2');
    await renderer.render(3, [1, 2]);
    expect(children).toHaveLength(1);

    await renderer.render(3, [1, 2, 2.5]);
    expect(children).toHaveLength(2);
    expect(children[1].requests[0].scaleFactors).toEqual([2.5]);
  });

  it('shares one cached image across every count shown as 99+', async () => {
    const fork = vi.fn(() => new FakeChild());
    const renderer = createWindowsBadgeRenderer({ fork });
    await renderer.render(100, [1]);
    expect(tagOf(renderer.cached(12345, [1])?.get(1))).toBe('99+@1');
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('evicts the least recently used images beyond the cache budget', async () => {
    const fork = vi.fn(() => new FakeChild());
    const renderer = createWindowsBadgeRenderer({ fork, cacheEntries: 8 });
    for (const count of [1, 2, 3, 4]) await renderer.render(count, [1, 2]);
    expect(renderer.cached(1, [1, 2])).not.toBeNull();
    await renderer.render(5, [1, 2]);
    expect(renderer.cached(2, [1, 2])).toBeNull();
    expect(renderer.cached(1, [1, 2])).not.toBeNull();
  });

  it.each([
    ['crash', (child: FakeChild) => child.emit('error', 'FatalError', 'skia', '')],
    ['exit', (child: FakeChild) => child.emit('exit', 3)],
    [
      'error reply',
      (child: FakeChild) =>
        child.emit('message', {
          kind: 'result',
          id: child.requests[0].id,
          ok: false,
          error: 'boom',
        }),
    ],
  ])('rejects without caching when the child reports %s', async (_name, fail) => {
    const child = new FakeChild('silent');
    const renderer = createWindowsBadgeRenderer({ fork: () => child });
    const pending = renderer.render(4, [1]);
    fail(child);
    await expect(pending).rejects.toThrow(/Windows badge renderer/);
    expect(child.kill).toHaveBeenCalled();
    expect(renderer.cached(4, [1])).toBeNull();
  });

  it('ignores forged or malformed replies and times out', async () => {
    vi.useFakeTimers();
    const child = new FakeChild('silent');
    const renderer = createWindowsBadgeRenderer({ fork: () => child, timeoutMs: 50 });
    const pending = renderer.render(5, [1, 2]);
    const assertion = expect(pending).rejects.toThrow('timed out');
    const id = child.requests[0].id;
    child.emit('message', {
      kind: 'result',
      id: 'other',
      ok: true,
      pngs: [fakePng('a'), fakePng('b')],
    });
    child.emit('message', { kind: 'result', id, ok: true, pngs: [fakePng('a')] });
    child.emit('message', {
      kind: 'result',
      id,
      ok: true,
      pngs: [fakePng('a'), new Uint8Array(12)],
    });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('rejects a failed fork and invalid inputs before starting a child', async () => {
    const renderer = createWindowsBadgeRenderer({
      fork: () => {
        throw new Error('no utility process');
      },
    });
    await expect(renderer.render(1, [1])).rejects.toThrow('failed to start');
    const fork = vi.fn(() => new FakeChild());
    const strict = createWindowsBadgeRenderer({ fork });
    await expect(strict.render(0, [1])).rejects.toThrow('positive integer');
    await expect(strict.render(1, [9])).rejects.toThrow('out of range');
    expect(fork).not.toHaveBeenCalled();
  });

  it('builds the Electron overlay from the common display scales only', () => {
    const images = new Map<number, Buffer>(
      [1, 1.25, 1.5, 1.75, 2, 3].map((scale) => [scale, Buffer.from(fakePng(`9@${scale}`))]),
    );
    expect(createWindowsBadgeIcon(images)).toBe(icon);
    expect(addRepresentation.mock.calls.map(([rep]) => rep.scaleFactor)).toEqual([
      1, 1.25, 1.5, 2, 3,
    ]);
    const [first] = addRepresentation.mock.calls[0];
    expect(first.dataURL).toBe(`data:image/png;base64,${images.get(1)!.toString('base64')}`);
  });
});
