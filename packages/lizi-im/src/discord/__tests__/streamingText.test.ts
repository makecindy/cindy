import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chunkDiscordFinalText } from '../chunk.js';
import { markdownToDiscord } from '../markdown.js';
import { startStreaming, UPDATE_THROTTLE_MS } from '../streamingText.js';

describe('discord streaming text', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttles edits and coalesces appends within the window', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps, '...');

    handle.append('a');
    handle.append('b');
    await vi.advanceTimersByTimeAsync(600);
    expect(deps.edit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS - 600);
    expect(deps.edit).toHaveBeenCalledTimes(1);
    expect(deps.edit).toHaveBeenLastCalledWith('dm-1|m1', 'ab');

    handle.append('c');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    expect(deps.edit).toHaveBeenCalledTimes(2);
    expect(deps.edit).toHaveBeenLastCalledWith('dm-1|m1', 'abc');
  });

  it('replace overwrites the streamed buffer', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    handle.append('ignored');
    handle.replace('replacement');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    expect(deps.edit).toHaveBeenCalledWith('dm-1|m1', 'replacement');
  });

  it('stops intermediate edits after the buffer exceeds 1900 chars', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    handle.replace('x'.repeat(1901));
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    expect(deps.edit).not.toHaveBeenCalled();
  });

  it('swallows intermediate edit failures and retries on the next flush', async () => {
    const deps = makeDeps();
    deps.edit
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(undefined);
    const handle = await startStreaming(deps);

    handle.append('a');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    handle.append('b');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    expect(deps.edit).toHaveBeenCalledTimes(2);
    expect(deps.edit).toHaveBeenNthCalledWith(1, 'dm-1|m1', 'a');
    expect(deps.edit).toHaveBeenNthCalledWith(2, 'dm-1|m1', 'ab');
  });

  it('finalizes long text with one edit and continuation sends', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    await handle.finalize('x'.repeat(3000));

    expect(deps.edit).toHaveBeenCalledTimes(1);
    expect(deps.send).toHaveBeenCalledTimes(2);
    expect(deps.edit.mock.calls[0][1].length).toBeLessThanOrEqual(2000);
    expect(deps.send.mock.calls[1][0].length).toBeLessThanOrEqual(2000);
  });

  it('sends the final reply as a new message when the placeholder can no longer be edited', async () => {
    const deps = makeDeps();
    deps.edit.mockRejectedValueOnce(new Error('Missing Access'));
    const handle = await startStreaming(deps);

    await handle.finalize('final answer');

    expect(deps.send).toHaveBeenLastCalledWith('final answer');
    expect(deps.remove).toHaveBeenCalledWith('dm-1|m1');
  });

  it('still fails when neither editing nor re-sending the final reply works', async () => {
    const deps = makeDeps();
    deps.edit.mockRejectedValueOnce(new Error('Missing Access'));
    const handle = await startStreaming(deps);
    deps.send.mockRejectedValueOnce(new Error('Missing Permissions'));

    await expect(handle.finalize('final answer')).rejects.toThrow('Missing Permissions');
  });

  it('finalize is idempotent', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    await handle.finalize('done');
    await handle.finalize('ignored');

    expect(deps.edit).toHaveBeenCalledTimes(1);
    expect(deps.edit).toHaveBeenCalledWith('dm-1|m1', 'done');
  });

  it('finalizes image-only markdown with non-empty edit before uploading images', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    await handle.finalize('![local](xdt-image://abc123)');

    expect(deps.resolveImageUrl).toHaveBeenCalledWith('xdt-image://abc123');
    expect(deps.edit).toHaveBeenCalledTimes(1);
    expect(deps.edit).toHaveBeenCalledWith('dm-1|m1', '🖼️');
    expect(deps.edit).not.toHaveBeenCalledWith('dm-1|m1', '');
    expect(deps.uploadImages).toHaveBeenCalledWith('dm-1|m1', ['/tmp/abc123.png']);
  });

  it.each(['', ' \n '])('removes progress for an empty final %j', async (text) => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    await handle.finalize(text);
    await handle.finalize(text);

    expect(deps.edit).not.toHaveBeenCalled();
    expect(deps.uploadImages).not.toHaveBeenCalled();
    expect(deps.remove).toHaveBeenCalledExactlyOnceWith('dm-1|m1');
  });

  it('close prevents future edits', async () => {
    const deps = makeDeps();
    const handle = await startStreaming(deps);

    handle.close();
    handle.append('ignored');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    expect(deps.edit).not.toHaveBeenCalled();
  });

  it('coalesces updates while an edit is in flight without concurrent bursts', async () => {
    const deps = makeDeps();
    let releaseFirstEdit!: () => void;
    let active = 0;
    let maxActive = 0;
    const edited: string[] = [];
    deps.edit.mockImplementation(async (_id: string, text: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      edited.push(text);
      try {
        if (edited.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstEdit = resolve;
          });
        }
      } finally {
        active -= 1;
      }
    });

    const handle = await startStreaming(deps);
    handle.replace('frame 1');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    expect(edited).toEqual(['frame 1']);

    for (let i = 2; i <= 6; i += 1) {
      handle.replace(`frame ${i}`);
      await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    }
    expect(edited).toEqual(['frame 1']);
    expect(maxActive).toBe(1);

    releaseFirstEdit();
    await vi.advanceTimersByTimeAsync(0);
    expect(edited).toEqual(['frame 1']);
    expect(maxActive).toBe(1);

    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    expect(edited).toEqual(['frame 1', 'frame 6']);
    expect(maxActive).toBe(1);

    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS * 3);
    expect(edited).toEqual(['frame 1', 'frame 6']);
  });

  it('does not spin after an intermediate edit failure when no newer updates arrive', async () => {
    const deps = makeDeps();
    deps.edit.mockRejectedValueOnce(new Error('404 Unknown Message'));
    const handle = await startStreaming(deps);

    handle.replace('failed frame');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    expect(deps.edit).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS * 5);
    expect(deps.edit).toHaveBeenCalledTimes(1);
  });

  it('drains in-flight edit on finalize and suppresses trailing edits after close', async () => {
    const deps = makeDeps();
    let releaseFirstEdit!: () => void;
    const edited: string[] = [];
    deps.edit.mockImplementation(async (_id: string, text: string) => {
      edited.push(text);
      if (edited.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstEdit = resolve;
        });
      }
    });

    const handle = await startStreaming(deps);
    handle.replace('in-flight');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    handle.replace('queued 1');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    handle.replace('queued 2');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);

    const finalizing = handle.finalize('final answer');
    await vi.advanceTimersByTimeAsync(0);
    expect(edited).toEqual(['in-flight']);

    releaseFirstEdit();
    await finalizing;
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS * 3);
    expect(edited).toEqual(['in-flight', 'final answer']);

    const closeDeps = makeDeps();
    let releaseBeforeClose!: () => void;
    const closeEdited: string[] = [];
    closeDeps.edit.mockImplementation(async (_id: string, text: string) => {
      closeEdited.push(text);
      if (closeEdited.length === 1) {
        await new Promise<void>((resolve) => {
          releaseBeforeClose = resolve;
        });
      }
    });
    const closing = await startStreaming(closeDeps);
    closing.replace('before close');
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS);
    closing.replace('dirty before close');
    closing.close();
    releaseBeforeClose();
    await vi.advanceTimersByTimeAsync(UPDATE_THROTTLE_MS * 3);
    expect(closeEdited).toEqual(['before close']);
  });
});

function makeDeps() {
  let next = 1;
  return {
    send: vi.fn(async (...args: [string]) => {
      void args;
      return `dm-1|m${next++}`;
    }),
    edit: vi.fn(async (...args: [string, string]) => {
      void args;
    }),
    remove: vi.fn<(messageId: string) => Promise<void>>(async () => {}),
    markdownToDiscord,
    chunk: chunkDiscordFinalText,
    resolveImageUrl: vi.fn((url: string) => `/tmp/${url.replace('xdt-image://', '')}.png`),
    uploadImages: vi.fn(async (...args: [string, string[]]) => {
      void args;
    }),
  };
}
