import { describe, expect, it, vi } from 'vitest';

import type { BotImConnectionRecord } from '../../../../shared/botImConnection';
import { removeConnection, type BotImTransportInstance, type ConnectionRemovalDeps } from '../botImConnectionCore';

const RECORD = { id: 'bic_1', botId: 'bot-1', channel: 'telegram', createdAt: 1, botContextId: 'ctx-1' } as BotImConnectionRecord;

function removal(options: { removeRecord?: () => Promise<unknown>; committedChecks?: number } = {}) {
  const calls: string[] = [];
  let committedChecks = 0;
  const transport = {
    kind: 'telegram',
    im: { disconnect: vi.fn(async () => { calls.push('disconnect'); }) },
    orchestrator: {
      turnRunner: { disposeOneSession: vi.fn(async () => { calls.push('disposeOne'); }) },
      disposeAllSessions: vi.fn(async () => { calls.push('disposeAll'); }),
    },
  } as unknown as BotImTransportInstance;
  const deps: ConnectionRemovalDeps = {
    read: () => RECORD,
    assertWritable: () => { calls.push('writable'); },
    live: () => ({ transport, release: async () => { calls.push('release'); } }),
    archiveLanes: async () => { calls.push('archive'); return ['lane-1']; },
    directDeliveryDirectory: () => 'unused',
    clearDirectDeliveries: () => { calls.push('clearDeliveries'); },
    purgeSecrets: () => { calls.push('purgeSecrets'); },
    removeRecord: options.removeRecord ?? (async () => { calls.push('removeRecord'); return true; }),
    broadcastChanged: () => { calls.push('broadcast'); },
    listPayload: () => ({ connections: [] }),
    log: { info: () => {}, warn: () => {} },
    assertCurrent: () => { calls.push('current'); },
    assertCommittedOwner: () => {
      committedChecks++;
      if (options.committedChecks !== undefined && committedChecks > options.committedChecks) {
        throw new Error('[PRECONDITION_FAILED] requesting document retired');
      }
      calls.push('committed');
    },
  };
  return { deps, calls };
}

describe('removeConnection release ownership', () => {
  it('keeps the listener when the record removal fails before commit', async () => {
    const { deps, calls } = removal({ removeRecord: async () => { throw new Error('disk full'); } });
    await expect(removeConnection(deps, RECORD.id)).rejects.toThrow('disk full');
    expect(calls).toEqual(['writable', 'current']);
  });

  it('releases the exact listener once when the requesting document retires right after commit', async () => {
    const { deps, calls } = removal({ committedChecks: 0 });
    await expect(removeConnection(deps, RECORD.id)).rejects.toThrow('requesting document retired');
    expect(calls).toEqual(['writable', 'current', 'removeRecord', 'release']);
  });

  it('releases the listener once when the requesting document retires while sessions drain', async () => {
    const { deps, calls } = removal({ committedChecks: 3 });
    await expect(removeConnection(deps, RECORD.id)).rejects.toThrow('requesting document retired');
    expect(calls).toEqual(['writable', 'current', 'removeRecord', 'committed', 'archive', 'committed', 'disposeOne', 'committed', 'disposeAll', 'release']);
    expect(calls).not.toContain('purgeSecrets');
    expect(calls).not.toContain('broadcast');
  });

  it('surfaces an unconfirmed close after commit instead of reporting the removal', async () => {
    const { deps, calls } = removal();
    deps.live = () => ({
      transport: removal().deps.live('x')!.transport,
      release: async () => { calls.push('release'); throw new Error('[UNAVAILABLE] IM_TRANSPORT_CLOSE_UNCONFIRMED'); },
    });
    await expect(removeConnection(deps, RECORD.id)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    expect(calls.filter(call => call === 'release')).toHaveLength(1);
    expect(calls).not.toContain('broadcast');
  });
});
