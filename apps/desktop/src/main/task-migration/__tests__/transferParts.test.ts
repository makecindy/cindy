import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { buildPeerAttachmentRef, createAdaptiveWindow, parsePeerAttachmentRef, resumableChunkBytes, type ChunkProbePart, type MigrationFileRef } from '@cindy/device-link';
import { sendParts, receiveParts, partJournalPath } from '../transferParts';
describe('migration through existing attachment-sized transfers', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-migration-parts-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  it('reassembles validated segments in order and keeps the source intact', async () => {
    const bytes = Buffer.from('project bytes spanning several objects');
    const source = path.join(root, 'source'),
      target = path.join(root, 'target');
    await fs.writeFile(source, bytes);
    const objects = new Map<string, Buffer>();
    const file = await sendParts(source, 7, async (part) => {
      const content = await fs.readFile(part),
        ref = String(objects.size);
      objects.set(ref, content);
      expect(content.length).toBeLessThanOrEqual(7);
      return {
        ref,
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    });
    await receiveParts(file, target, async (part, destination) => {
      await fs.writeFile(destination, objects.get(part.ref)!);
    });
    expect(await fs.readFile(target)).toEqual(bytes);
    expect(await fs.readFile(source)).toEqual(bytes);
    expect((await fs.readdir(root)).sort()).toEqual(['source', 'target']);
  });
  it('stops on a truncated segment without consuming source data', async () => {
    await expect(
      receiveParts(
        { size: 8, parts: [{ ref: 'one', size: 8, sha256: 'a'.repeat(64) }] },
        path.join(root, 'target'),
        async (_part, destination) => {
          await fs.writeFile(destination, 'bad');
        },
      ),
    ).rejects.toThrow('MIGRATION_INVALID_FILE');
    expect(await fs.readdir(root)).toEqual(['target']);
  });
});

describe('resumable and windowed part transfer', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-migration-resume-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function peer() {
    const stored = new Map<string, Buffer>();
    let sentBytes = 0;
    let seq = 0;
    let failAfter = Infinity;
    let accepted = 0;
    let active = 0;
    let peak = 0;
    const send = async (file: string): Promise<MigrationFileRef> => {
      active++;
      peak = Math.max(peak, active);
      try {
        const content = await fs.readFile(file);
        sentBytes += content.length;
        await Promise.resolve();
        if (accepted >= failAfter) throw new Error('MIGRATION_DISCONNECTED');
        accepted++;
        const sha256 = createHash('sha256').update(content).digest('hex');
        const ticket = `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, '0')}`;
        stored.set(ticket, content);
        return { ref: buildPeerAttachmentRef({ ticket, size: content.length, sha256 }), size: content.length, sha256 };
      } finally {
        active--;
      }
    };
    const probes: ChunkProbePart[][] = [];
    const probe = async (parts: ChunkProbePart[]) => {
      probes.push(parts);
      return new Set(parts.filter((part) => stored.has(part.ticket)).map((part) => part.ticket));
    };
    return {
      send, probe, probes, stored,
      get sentBytes() { return sentBytes; },
      get peak() { return peak; },
      resetPeak() { peak = 0; },
      disconnectAfter(parts: number) { failAfter = parts; accepted = 0; },
      reconnect() { failAfter = Infinity; },
    };
  }

  async function assemble(file: Awaited<ReturnType<typeof sendParts>>, stored: Map<string, Buffer>, target: string) {
    await receiveParts(file, target, async (part, destination) => {
      await fs.writeFile(destination, stored.get(parsePeerAttachmentRef(part.ref)!.ticket)!);
    });
  }

  it('resends no more than 5% of a 1 GiB-shaped transfer interrupted at 80%', async () => {
    const scale = 16384;
    const total = 1024 ** 3 / scale;
    const partBytes = resumableChunkBytes(1024 ** 3, 72 * 1024 ** 2) / scale;
    const parts = Math.ceil(total / partBytes);
    const bytes = randomBytes(total);
    const source = path.join(root, 'workspace.tar');
    await fs.writeFile(source, bytes);
    const remote = peer();
    const resume = () => ({
      journal: partJournalPath(source),
      probe: remote.probe,
      window: createAdaptiveWindow({ chunkBytes: partBytes, memoryBudgetBytes: partBytes * 2, max: 1 }),
    });
    remote.disconnectAfter(Math.floor(parts * 0.8));
    await expect(sendParts(source, partBytes, remote.send, undefined, resume())).rejects.toThrow('MIGRATION_DISCONNECTED');
    const firstAttempt = remote.sentBytes;
    expect(remote.stored.size).toBe(Math.floor(parts * 0.8));
    expect(firstAttempt).toBeLessThan(bytes.length);
    remote.reconnect();
    const file = await sendParts(source, partBytes, remote.send, undefined, resume());
    expect(firstAttempt).toBeGreaterThanOrEqual(bytes.length * 0.8);
    const retransmitted = remote.sentBytes - bytes.length;
    expect(retransmitted).toBeLessThanOrEqual(bytes.length * 0.05);
    expect(remote.probes).toHaveLength(1);
    const target = path.join(root, 'target');
    await assemble(file, remote.stored, target);
    expect(await fs.readFile(target)).toEqual(bytes);
    expect((await fs.readdir(root)).filter((name) => name.startsWith('parts-'))).toEqual([]);
  });

  it('resends a part the peer no longer holds and ignores a journal for a changed source', async () => {
    const source = path.join(root, 'bundle');
    await fs.writeFile(source, Buffer.alloc(40, 7));
    const remote = peer();
    const opts = () => ({ journal: partJournalPath(source), probe: remote.probe });
    await sendParts(source, 10, remote.send, undefined, opts());
    expect(remote.sentBytes).toBe(40);
    const [lost] = remote.stored.keys();
    remote.stored.delete(lost);
    await sendParts(source, 10, remote.send, undefined, opts());
    expect(remote.sentBytes).toBe(50);
    await fs.writeFile(source, Buffer.alloc(40, 9));
    await fs.utimes(source, new Date(), new Date(Date.now() + 5000));
    await sendParts(source, 10, remote.send, undefined, opts());
    expect(remote.sentBytes).toBe(90);
  });

  it('falls back to resending everything when the peer cannot be probed', async () => {
    const source = path.join(root, 'bundle');
    await fs.writeFile(source, Buffer.alloc(30, 1));
    const remote = peer();
    await sendParts(source, 10, remote.send, undefined, { journal: partJournalPath(source), probe: remote.probe });
    await sendParts(source, 10, remote.send, undefined, {
      journal: partJournalPath(source),
      probe: async () => { throw new Error('INVALID_PEER_ATTACHMENT'); },
    });
    expect(remote.sentBytes).toBe(60);
    await sendParts(source, 10, remote.send);
    expect(remote.sentBytes).toBe(90);
  });

  it('keeps in-flight staging bounded by the window, not by the file size', async () => {
    const remote = peer();
    for (const parts of [8, 128]) {
      const source = path.join(root, `file-${parts}`);
      await fs.writeFile(source, Buffer.alloc(parts * 64, 3));
      remote.resetPeak();
      await sendParts(source, 64, remote.send, undefined, {
        journal: partJournalPath(source),
        window: createAdaptiveWindow({ chunkBytes: 64, memoryBudgetBytes: 64 * 3, initial: 3 }),
      });
      expect(remote.peak).toBe(3);
    }
  });

  it('reuses a confirmed single-object upload without sending it again', async () => {
    const source = path.join(root, 'session.cshare');
    await fs.writeFile(source, 'session');
    const remote = peer();
    const first = await sendParts(source, 1024, remote.send, undefined, { journal: partJournalPath(source), probe: remote.probe });
    const second = await sendParts(source, 1024, remote.send, undefined, { journal: partJournalPath(source), probe: remote.probe });
    expect(second).toEqual(first);
    expect(remote.sentBytes).toBe(7);
  });

  it('settles a stalled probe when the transfer is cancelled', async () => {
    const source = path.join(root, 'bundle');
    await fs.writeFile(source, Buffer.alloc(30, 2));
    const remote = peer();
    await sendParts(source, 10, remote.send, undefined, {
      journal: partJournalPath(source),
      probe: remote.probe,
    });
    const sentBefore = remote.sentBytes;
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    let release!: () => void;
    const stalled = new Promise<Set<string>>((resolve) => { release = resolve; });
    const second = sendParts(source, 10, remote.send, controller.signal, {
      journal: partJournalPath(source),
      probe: (_parts, signal) => {
        observedSignal = signal;
        return stalled;
      },
    });
    await vi.waitFor(() => expect(observedSignal).toBe(controller.signal));
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(remote.sentBytes).toBe(sentBefore);
    release(new Set());
  });

  it('does not resend a single-part file when the probe is cancelled', async () => {
    const source = path.join(root, 'single');
    await fs.writeFile(source, Buffer.alloc(10, 4));
    const remote = peer();
    await sendParts(source, 10, remote.send, undefined, {
      journal: partJournalPath(source),
      probe: remote.probe,
    });
    const sentBefore = remote.sentBytes;
    const controller = new AbortController();
    let probed = false;
    const stalled = new Promise<Set<string>>(() => {});
    const second = sendParts(source, 10, remote.send, controller.signal, {
      journal: partJournalPath(source),
      probe: () => {
        probed = true;
        return stalled;
      },
    });
    await vi.waitFor(() => expect(probed).toBe(true));
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(remote.sentBytes).toBe(sentBefore);
  });
});
