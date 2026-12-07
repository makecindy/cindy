import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateOrcaTurnGate,
  setOrcaTurnGateEvaluator,
} from '../claude-hooks/orca-turn-gate-hook.js';

/**
 * 转发器语义：maker-core 在会话构造时把 evaluateOrcaTurnGate 装进 Stop hook；
 * 未安装判定器或判定器抛错时都必须放行回合，不能因为检查本身失败把用户卡住。
 */
describe('desktop orca turn gate forwarder', () => {
  it('forwards the Cindy session id and the final text to the installed evaluator', async () => {
    const evaluator = vi.fn().mockResolvedValue('blocked reason');
    setOrcaTurnGateEvaluator(evaluator);
    await expect(evaluateOrcaTurnGate('cindy-session', 'wake_kind=dispatched')).resolves.toBe(
      'blocked reason',
    );
    expect(evaluator).toHaveBeenCalledWith('cindy-session', 'wake_kind=dispatched');
  });

  it('lets the turn end when no evaluator is installed', async () => {
    setOrcaTurnGateEvaluator(null);
    await expect(evaluateOrcaTurnGate('cindy-session', 'anything')).resolves.toBeUndefined();
  });

  it('lets the turn end when the evaluator throws', async () => {
    setOrcaTurnGateEvaluator(vi.fn().mockRejectedValue(new Error('boom')));
    await expect(evaluateOrcaTurnGate('cindy-session', 'anything')).resolves.toBeUndefined();
  });
});

afterEach(() => {
  setOrcaTurnGateEvaluator(null);
});
