import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pendingSendSpins, type MobilePendingSendPhase } from '@/session/pendingSendItems';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8').replace(/\r\n/g, '\n');
}

const SCREEN = 'app/sessions/[sessionId].tsx';

describe('mobile sending queue badge', () => {
  it('spins for every phase that has not been confirmed as queued', () => {
    const expectedByPhase: Record<MobilePendingSendPhase, boolean> = {
      saving: true,
      sending: true,
      settling: true,
      uploading: true,
      queued: false,
      accepted: false,
      waiting: false,
      failed: false,
      editing: false,
    };
    for (const phase of Object.keys(expectedByPhase) as MobilePendingSendPhase[]) {
      expect(pendingSendSpins(phase), phase).toBe(expectedByPhase[phase]);
    }

    const bubble = readSource('src/session/PendingSendBubble.tsx');
    expect(bubble).toContain('const spinning = pendingSendSpins(item.phase);');
    expect(bubble).toContain('<ActivityIndicator color={colors.textTertiary} size="small" />');
    expect(bubble).toContain('<ListEnd color={colors.textTertiary}');
    expect(bubble).toContain("t('message.queue.sendingMessage', { text: bubbleLabel })");
  });

  it('feeds the in-flight enqueue set into the pending bubbles', () => {
    const source = readSource(SCREEN);

    expect(source).toContain('sendingClientIds: sendingQueueBadgeClientIds,');
    expect(source).toContain("!(record.state === 'host-owned' && isDurableOutboxHandedOff(record))");
    expect(source).toContain('sending.add(record.item.clientId)');
    expect(source.match(/markQueueItemSending\(queued\);/g)).toHaveLength(1);
    expect(source.match(/clearQueueItemSending\(queued, enqueueAccepted, projectionBeforeSend\);/g)).toHaveLength(1);
    expect(source).toContain('} finally {\n        clearQueueItemSending(queued, enqueueAccepted, projectionBeforeSend);\n      }');
    expect(source).toContain("creationTask?.status === 'running'");
    expect(source).toContain('creationTask.firstMessageClientId');
  });
});
