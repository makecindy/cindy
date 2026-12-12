import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(
  resolve(__dirname, '..', 'maker-ipc', 'register.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('/clear:墓碑 → cleared_at 落库 → 封 clear 边界', () => {
  const handlerStart = registerSource.indexOf('MAKER_INVOKE.INPUT_CLEAR_SESSION');
  const handlerEnd = registerSource.indexOf('MAKER_INVOKE.ABORT_SESSION', handlerStart);
  const handler = registerSource.slice(handlerStart, handlerEnd);

  it('三步都在同一个 handler 内', () => {
    expect(handlerStart).toBeGreaterThan(-1);
    expect(handlerEnd).toBeGreaterThan(handlerStart);
    expect(handler).toContain('agentHandoffPending.invalidate(sid)');
    expect(handler).toContain('await clearSessionContextInDb(sid, clearBoundaryMs)');
    expect(handler).toContain('agentHandoffPending.sealClearBoundary(sid)');
  });

  it('顺序不可颠倒:纪元推进排在 cleared_at 落库之后,墓碑排在最前', () => {
    const tombstoneAt = handler.indexOf('agentHandoffPending.invalidate(sid)');
    const persistAt = handler.indexOf('await clearSessionContextInDb(sid, clearBoundaryMs)');
    const epochAt = handler.indexOf('agentHandoffPending.sealClearBoundary(sid)');
    expect(tombstoneAt).toBeLessThan(persistAt);
    expect(persistAt).toBeLessThan(epochAt);
  });

  it('落库失败不跳过纪元推进:catch 掉而不是让 handler 抛出', () => {
    const persistAt = handler.indexOf('await clearSessionContextInDb(sid, clearBoundaryMs)');
    const epochAt = handler.indexOf('agentHandoffPending.sealClearBoundary(sid)');
    const between = handler.slice(persistAt, epochAt);
    expect(between).toContain('} catch (err) {');
    expect(between).not.toContain('throw');
  });
});
