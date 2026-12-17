import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('send enqueue weak-network retry ordering', () => {
  const source = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');

  const LOOP_MARKER = 'for (let attempt = 0; ; attempt++) {';
  const extractRetryLoops = (): string[] => {
    const loops: string[] = [];
    for (let from = source.indexOf(LOOP_MARKER); from > -1; from = source.indexOf(LOOP_MARKER, from + 1)) {
      const endMatch = /remoteSessionStore\.setInputProjectionIfCurrent\(\s*[^,]+,\s*projection,\s*projectionEpochAtRequestStart,\s*\{\s*expectedRemoteEpoch:\s*projectionRemoteEpochAtRequestStart,\s*acceptedClientId:\s*queued\.clientId,\s*source:\s*\{\s*deviceId,\s*connectionEpoch\s*\}\s*\},\s*\);/.exec(source.slice(from));
      expect(endMatch).not.toBeNull();
      loops.push(source.slice(from, from + (endMatch?.index ?? 0)));
    }
    return loops;
  };

  it('重试门槛必须要求可安全重发的传输错误且非 in-flight(兼容直发路径)', () => {
    expect(source).toMatch(/import \{ isInFlightDeviceLinkError, isSharedTaskPeer(?:, \w+)* \} from '@cindy\/device-link';/);
    expect(source).toContain("code === 'NOT_CONNECTED' || code === 'BACKPRESSURE'");
    expect(source).toContain("formatted.includes('[BACKPRESSURE]')");
    const loops = extractRetryLoops();
    expect(loops).toHaveLength(1);
    const delivery = readFileSync(resolve(process.cwd(), 'src/session/durableOutboxDelivery.ts'), 'utf8');
    expect(delivery).toContain('record.retrySafe && projection.inputDeliveryVersion === 1');
    const projectionRead = delivery.indexOf('projection = await deps.projection(record);');
    const recheck = delivery.indexOf("if (retryWithDurableDelivery && await confirmHistory(true, true) === 'handled') return;");
    const missCheck = delivery.indexOf('await confirmMissing();', recheck);
    const enqueue = delivery.indexOf('deps.enqueue(record');
    expect(projectionRead).toBeGreaterThan(-1);
    expect(recheck).toBeGreaterThan(-1);
    expect(missCheck).toBeGreaterThan(recheck);
    expect(enqueue).toBeGreaterThan(projectionRead);
    expect(enqueue).toBeGreaterThan(missCheck);
    for (const loopBody of loops) {
      expect(loopBody).toContain('|| isInFlightDeviceLinkError(err)');
      expect(loopBody).toContain('|| !isRetryableEnqueueTransportError(err)');
    }
  });

  it('不允许回归为「NOT_CONNECTED 保证未送达」的盲重注释,也不允许用 pendingQueue 对账当放行依据', () => {
    expect(source).not.toContain('被控端不可能收到');
    expect(source).not.toContain('绝不会造成重复入队');
    for (const loopBody of extractRetryLoops()) {
      expect(loopBody).not.toContain('getProjection');
    }
  });
});
