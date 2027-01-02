import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRolloutPlanPoller,
  type RolloutPlanPollerFileHandle,
  type RolloutPlanPollerFileOps,
} from './rollout-plan-poller.js';
import { extractRolloutUpdatePlanFunctionCallEvent } from './translator.js';

function makeUpdatePlanLine(callId: string, turnId: string, step: string, status = 'in_progress'): string {
  return JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'function_call',
      name: 'update_plan',
      call_id: callId,
      arguments: JSON.stringify({
        plan: [{ step, status }],
      }),
      internal_chat_message_metadata_passthrough: {
        turn_id: turnId,
      },
    },
  });
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createRolloutPlanPoller', () => {
  const tempDirs: string[] = [];

  async function createTempRolloutFile(initialContent: string | Buffer): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rollout-plan-poller-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'rollout.jsonl');
    await fs.writeFile(filePath, initialContent);
    return filePath;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reads across multiple bounded chunks and extracts update_plan events without allocating stat.size', async () => {
    const line1 = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(120) } });
    const line2 = makeUpdatePlanLine('call-1', 'turn-1', 'step across chunk boundaries');
    const line3 = makeUpdatePlanLine('call-2', 'turn-1', 'appended second step', 'completed');
    const filePath = await createTempRolloutFile(`${line1}\n${line2}\n`);

    const allocatedSizes: number[] = [];
    const extracted: Array<{ callId: string | null; step: string }> = [];
    const poller = createRolloutPlanPoller({
      chunkBytes: 64,
      allocateBuffer: (size) => {
        allocatedSizes.push(size);
        return Buffer.alloc(size);
      },
      onLine: (line, allowFallbackTurnId) => {
        const parsed = extractRolloutUpdatePlanFunctionCallEvent(
          JSON.parse(line),
          allowFallbackTurnId ? 'turn-1' : undefined,
          { requireTurnId: true },
        );
        if (!parsed) return;
        const plan = (parsed.event.data as { input?: { plan?: Array<{ step: string }> } }).input?.plan;
        extracted.push({ callId: parsed.callId, step: plan?.[0]?.step ?? '' });
      },
    });
    poller.setPath(filePath);

    await poller.poll(false);
    expect(allocatedSizes).toEqual([64]);
    expect(extracted).toEqual([{ callId: 'call-1', step: 'step across chunk boundaries' }]);

    const splitIndex = Math.floor(line3.length / 2);
    await fs.appendFile(filePath, line3.slice(0, splitIndex));
    await poller.poll(true);
    expect(extracted).toHaveLength(1);

    await fs.appendFile(filePath, `${line3.slice(splitIndex)}\n`);
    await poller.poll(true);
    expect(allocatedSizes).toEqual([64]);
    expect(extracted).toEqual([
      { callId: 'call-1', step: 'step across chunk boundaries' },
      { callId: 'call-2', step: 'appended second step' },
    ]);
  });

  it('preserves multi-byte UTF-8 Chinese and emoji characters split across chunk boundaries', async () => {
    const stepText = '分块读取中文计划🚀边界验证🎯完成';
    const line = makeUpdatePlanLine('call-utf8', 'turn-utf8', stepText);
    const bytes = Buffer.from(`${line}\n`, 'utf8');
    const emojiOffset = bytes.indexOf(Buffer.from('🚀', 'utf8'));
    const chineseOffset = bytes.indexOf(Buffer.from('中', 'utf8'));
    expect(emojiOffset).toBeGreaterThan(0);
    expect(chineseOffset).toBeGreaterThan(0);

    const filePath = await createTempRolloutFile(bytes);
    const chunkSizes = [chineseOffset + 1, emojiOffset + 2, 7];

    for (const chunkBytes of chunkSizes) {
      const steps: string[] = [];
      const poller = createRolloutPlanPoller({
        chunkBytes,
        onLine: (rawLine) => {
          const parsed = extractRolloutUpdatePlanFunctionCallEvent(
            JSON.parse(rawLine),
            'turn-utf8',
            { requireTurnId: true },
          );
          if (!parsed) return;
          const plan = (parsed.event.data as { input?: { plan?: Array<{ step: string }> } }).input?.plan;
          if (plan?.[0]?.step) steps.push(plan[0].step);
        },
      });
      poller.setPath(filePath);
      await poller.poll(true);
      expect(steps).toEqual([stepText]);
    }
  });

  it('resets offset, remainder, oversized-line skip state, and StringDecoder on file truncation', async () => {
    const incompleteUtf8 = Buffer.from([0xe4, 0xb8]);
    const freshLine = makeUpdatePlanLine('call-trunc', 'turn-trunc', '截断恢复🚀');
    const freshBytes = Buffer.from(`${freshLine}\n`, 'utf8');
    const maxLineChars = freshLine.length + 32;
    const oversizedPartial = Buffer.concat([
      Buffer.from('{"oversized":"', 'utf8'),
      Buffer.alloc(maxLineChars + 128, 0x61),
      incompleteUtf8,
    ]);
    const filePath = await createTempRolloutFile(oversizedPartial);

    const lines: string[] = [];
    const poller = createRolloutPlanPoller({
      chunkBytes: 32,
      maxLineChars,
      onLine: (line) => lines.push(line),
    });
    poller.setPath(filePath);

    await poller.poll(true);
    expect(lines).toEqual([]);

    await fs.writeFile(filePath, freshBytes);
    await poller.poll(true);

    expect(lines).toEqual([freshLine]);
    const parsed = extractRolloutUpdatePlanFunctionCallEvent(
      JSON.parse(lines[0]!),
      'turn-trunc',
      { requireTurnId: true },
    );
    expect((parsed?.event.data as { input?: { plan?: Array<{ step: string }> } }).input?.plan).toEqual([
      { step: '截断恢复🚀', status: 'in_progress' },
    ]);
  });

  it('prevents concurrent overlapping poll calls via in-flight reentrancy guard', async () => {
    const content = Buffer.from(`${makeUpdatePlanLine('call-conc', 'turn-conc', 'single delivery')}\n`, 'utf8');
    const readGate = createDeferred<void>();
    const readStarted = createDeferred<void>();
    let openCount = 0;
    let closeCount = 0;

    const fsOps: RolloutPlanPollerFileOps = {
      stat: async () => ({ size: content.length }),
      open: async (): Promise<RolloutPlanPollerFileHandle> => {
        openCount += 1;
        return {
          read: async (buffer, offset, length, position) => {
            readStarted.resolve();
            await readGate.promise;
            const copied = content.copy(buffer, offset, position, position + length);
            return { bytesRead: copied };
          },
          close: async () => {
            closeCount += 1;
          },
        };
      },
    };

    const lines: string[] = [];
    const poller = createRolloutPlanPoller({
      chunkBytes: 512,
      fsOps,
      onLine: (line) => lines.push(line),
    });
    poller.setPath('/virtual/rollout.jsonl');

    const firstPoll = poller.poll(false);
    await readStarted.promise;

    const overlappingPollA = poller.poll(true);
    const overlappingPollB = poller.poll(true);
    await Promise.all([overlappingPollA, overlappingPollB]);
    expect(openCount).toBe(1);

    readGate.resolve();
    await firstPoll;

    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(lines).toHaveLength(1);
  });

  it('exits chunk loop promptly and closes file handle when stopped mid-read', async () => {
    const line1 = `${makeUpdatePlanLine('call-stop-1', 'turn-stop', 'first')}\n`;
    const line2 = `${makeUpdatePlanLine('call-stop-2', 'turn-stop', 'second')}\n`;
    const content = Buffer.from(`${line1}${line2}`, 'utf8');

    const firstReadGate = createDeferred<void>();
    const firstReadStarted = createDeferred<void>();
    let readCalls = 0;
    let closeCalls = 0;

    const fsOps: RolloutPlanPollerFileOps = {
      stat: async () => ({ size: content.length }),
      open: async (): Promise<RolloutPlanPollerFileHandle> => ({
        read: async (buffer, offset, length, position) => {
          readCalls += 1;
          if (readCalls === 1) {
            firstReadStarted.resolve();
            await firstReadGate.promise;
          }
          const copied = content.copy(buffer, offset, position, position + length);
          return { bytesRead: copied };
        },
        close: async () => {
          closeCalls += 1;
        },
      }),
    };

    const lines: string[] = [];
    const poller = createRolloutPlanPoller({
      chunkBytes: 32,
      fsOps,
      onLine: (line) => lines.push(line),
    });
    poller.setPath('/virtual/rollout.jsonl');

    const pollPromise = poller.poll(true);
    await firstReadStarted.promise;
    poller.stop();
    firstReadGate.resolve();
    await pollPromise;

    expect(readCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(lines).toEqual([]);
  });

  it.each(['stat', 'open'] as const)('abandons a poll when its path changes during %s', async (stage) => {
    const oldContent = Buffer.from(`${makeUpdatePlanLine('old', 'turn', 'old content'.repeat(20))}\n`);
    const newLine = makeUpdatePlanLine('new', 'turn', 'new content');
    const newContent = Buffer.from(`${newLine}\n`);
    const entered = createDeferred();
    const release = createDeferred();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    const oldClose = vi.fn(async () => {});
    const read = vi.fn(async (filePath: string, buffer: Buffer, offset: number, length: number, position: number) => ({
      bytesRead: (filePath === 'A' ? oldContent : newContent).copy(buffer, offset, position, position + length),
    }));
    const open = vi.fn(async (filePath: string): Promise<RolloutPlanPollerFileHandle> => {
      if (filePath === 'A' && stage === 'open') await pause();
      return {
        read: (buffer, offset, length, position) => read(filePath, buffer, offset, length, position),
        close: filePath === 'A' ? oldClose : async () => {},
      };
    });
    const onLine = vi.fn();
    const poller = createRolloutPlanPoller({
      onLine,
      fsOps: {
        stat: async (filePath) => {
          if (filePath === 'A' && stage === 'stat') await pause();
          return { size: (filePath === 'A' ? oldContent : newContent).length };
        },
        open,
      },
    });
    poller.setPath('A');
    const first = poller.poll(false);
    await entered.promise;
    poller.setPath('B');
    release.resolve();
    await first;
    expect(open.mock.calls).toEqual(stage === 'stat' ? [] : [['A', 'r']]);
    expect(oldClose).toHaveBeenCalledTimes(stage === 'stat' ? 0 : 1);
    expect(read).not.toHaveBeenCalled();
    expect(onLine).not.toHaveBeenCalled();

    await poller.poll(true);
    expect(read.mock.calls.map(([filePath, , , length, position]) => [filePath, length, position]))
      .toEqual([['B', newContent.length, 0]]);
    expect(onLine.mock.calls).toEqual([[newLine, true]]);
  });

  it('discards a stale read after switching away and back to a replaced file', async () => {
    const oldLine = makeUpdatePlanLine('old', 'turn', '旧🚀');
    const newLine = makeUpdatePlanLine('new', 'turn', '新🚀'.repeat(20));
    const oldContent = Buffer.from(`${oldLine}\n`);
    const oldPrefixLength = oldContent.indexOf(Buffer.from('🚀')) + 2;
    let content = oldContent.subarray(0, oldPrefixLength);
    const entered = createDeferred();
    const release = createDeferred();
    const staleClose = vi.fn(async () => {});
    let opens = 0;
    const positions: number[] = [];
    const onLine = vi.fn();
    const poller = createRolloutPlanPoller({
      onLine,
      fsOps: {
        stat: async () => ({ size: content.length }),
        open: async () => {
          const snapshot = content;
          const stale = ++opens === 2;
          return {
            read: async (buffer, offset, length, position) => {
              positions.push(position);
              if (stale) {
                entered.resolve();
                await release.promise;
              }
              return { bytesRead: snapshot.copy(buffer, offset, position, position + length) };
            },
            close: stale ? staleClose : async () => {},
          };
        },
      },
    });
    poller.setPath('A');
    await poller.poll(false);
    expect(onLine).not.toHaveBeenCalled();

    content = oldContent;
    const stale = poller.poll(false);
    await entered.promise;
    poller.setPath('B');
    poller.setPath('A');
    content = Buffer.from(`${newLine}\n`);
    release.resolve();
    await stale;
    expect(positions).toEqual([0, oldPrefixLength]);
    expect(staleClose).toHaveBeenCalledTimes(1);
    expect(onLine).not.toHaveBeenCalled();

    await poller.poll(true);
    expect(positions).toEqual([0, oldPrefixLength, 0]);
    expect(onLine.mock.calls).toEqual([[newLine, true]]);
  });

  it.each(['setPath', 'stop'] as const)('stops dispatch and reading when onLine calls %s', async (action) => {
    const first = makeUpdatePlanLine('first', 'turn', 'first');
    const second = makeUpdatePlanLine('second', 'turn', 'second');
    const fresh = makeUpdatePlanLine('fresh', 'turn', 'fresh');
    const firstChunk = `${first}\n${second}\n{"partial":"`;
    const oldContent = Buffer.from(`${firstChunk}${'a'.repeat(1024)}"}\n`);
    const newContent = Buffer.from(`${fresh}\n`);
    const readPaths: string[] = [];
    const closedPaths: string[] = [];
    const onLine = vi.fn((line: string) => {
      if (line !== first) return;
      if (action === 'setPath') poller.setPath('B');
      else poller.stop();
    });
    const poller = createRolloutPlanPoller({
      chunkBytes: Buffer.byteLength(firstChunk),
      onLine,
      fsOps: {
        stat: async (filePath) => ({ size: (filePath === 'A' ? oldContent : newContent).length }),
        open: async (filePath) => ({
          read: async (buffer, offset, length, position) => {
            readPaths.push(filePath);
            return { bytesRead: (filePath === 'A' ? oldContent : newContent).copy(buffer, offset, position, position + length) };
          },
          close: async () => { closedPaths.push(filePath); },
        }),
      },
    });
    poller.setPath('A');
    await poller.poll(false);
    expect(onLine.mock.calls).toEqual([[first, false]]);
    expect(readPaths).toEqual(['A']);
    expect(closedPaths).toEqual(['A']);

    await poller.poll(true);
    expect(readPaths).toEqual(action === 'setPath' ? ['A', 'B'] : ['A']);
    expect(onLine.mock.calls).toEqual(action === 'setPath' ? [[first, false], [fresh, true]] : [[first, false]]);
  });

  it('skips oversized single JSONL lines while preserving parsing of subsequent valid lines', async () => {
    const hugeLine = JSON.stringify({
      type: 'response_item',
      payload: { type: 'image', data: 'A'.repeat(2048) },
    });
    const validAfterMultiChunk = makeUpdatePlanLine('call-after-huge', 'turn-huge', 'after multi-chunk oversized');
    const singleChunkOversized = `{"huge":"${'B'.repeat(300)}"}`;
    const validAfterSingleChunk = makeUpdatePlanLine('call-after-single', 'turn-huge', 'after single-chunk oversized');

    const filePath = await createTempRolloutFile(
      `${hugeLine}\n${validAfterMultiChunk}\r\n${singleChunkOversized}\n${validAfterSingleChunk}\n`,
    );

    for (const chunkBytes of [64, 512]) {
      const extractedSteps: string[] = [];
      const receivedLines: string[] = [];
      const poller = createRolloutPlanPoller({
        chunkBytes,
        maxLineChars: 280,
        onLine: (line) => {
          receivedLines.push(line);
          const parsed = extractRolloutUpdatePlanFunctionCallEvent(
            JSON.parse(line),
            'turn-huge',
            { requireTurnId: true },
          );
          const plan = (parsed?.event.data as { input?: { plan?: Array<{ step: string }> } } | undefined)?.input?.plan;
          if (plan?.[0]?.step) extractedSteps.push(plan[0].step);
        },
      });
      poller.setPath(filePath);

      await poller.poll(true);

      expect(receivedLines).toEqual([validAfterMultiChunk, validAfterSingleChunk]);
      expect(extractedSteps).toEqual([
        'after multi-chunk oversized',
        'after single-chunk oversized',
      ]);
    }
  });

  it('catches allocation, open, read, and stat errors without producing unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const content = Buffer.from(`${makeUpdatePlanLine('call-recover', 'turn-err', 'recovered')}\n`, 'utf8');
      const errors: unknown[] = [];
      let failAlloc = true;
      let failOpen = false;
      let failRead = false;
      let failStat = false;
      let closeCalls = 0;

      const fsOps: RolloutPlanPollerFileOps = {
        stat: async () => {
          if (failStat) throw new Error('ENOENT');
          return { size: content.length };
        },
        open: async (): Promise<RolloutPlanPollerFileHandle> => {
          if (failOpen) throw new Error('EACCES');
          return {
            read: async (buffer, offset, length, position) => {
              if (failRead) throw new Error('EIO');
              const copied = content.copy(buffer, offset, position, position + length);
              return { bytesRead: copied };
            },
            close: async () => {
              closeCalls += 1;
            },
          };
        },
      };

      const lines: string[] = [];
      const poller = createRolloutPlanPoller({
        chunkBytes: 64,
        fsOps,
        allocateBuffer: (size) => {
          if (failAlloc) throw new RangeError('Array buffer allocation failed');
          return Buffer.alloc(size);
        },
        onLine: (line) => lines.push(line),
        onError: (error) => errors.push(error),
      });
      poller.setPath('/virtual/rollout.jsonl');

      await poller.poll(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(RangeError);
      expect(lines).toEqual([]);

      failAlloc = false;
      failOpen = true;
      void poller.poll(true);
      await vi.waitFor(() => {
        expect(errors).toHaveLength(2);
      });
      expect(String(errors[1])).toContain('EACCES');

      failOpen = false;
      failRead = true;
      await poller.poll(true);
      expect(errors).toHaveLength(3);
      expect(String(errors[2])).toContain('EIO');
      expect(closeCalls).toBe(1);

      failRead = false;
      failStat = true;
      await poller.poll(true);
      expect(errors).toHaveLength(3);

      failStat = false;
      await poller.poll(true);
      expect(lines).toHaveLength(1);
      expect(closeCalls).toBe(2);

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
