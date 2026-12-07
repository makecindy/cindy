import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateOrcaTurnGate,
  setOrcaTurnGateEvaluator,
} from '../claude-hooks/orca-turn-gate-hook.js';

const hostIndexSource = readFileSync(
  fileURLToPath(new URL('../index.ts', import.meta.url)),
  'utf8',
);

/**
 * 装配路径回归：桌面构造 ClaudeCodeAgent 时必须把转发器交给 maker-core，
 * 否则 maker-core 的 buildClaudeOrcaTurnGateHooks 拿到 undefined、整个 Stop
 * 检查不注册（Claude Lead 写出假 wake_kind 也不会被拦）。源码断言是因为这条
 * 链跨三个包、且失败是静默的——直接断言装配点比模拟整套依赖更接近真实。
 */
describe('desktop orca turn gate wiring', () => {
  it('passes the forwarder into the ClaudeCodeAgent dependency bag', () => {
    expect(hostIndexSource).toContain(
      "import { evaluateOrcaTurnGate } from './claude-hooks/orca-turn-gate-hook.js';",
    );
    const start = hostIndexSource.indexOf('new ClaudeCodeAgent({');
    expect(start).toBeGreaterThan(-1);
    const end = hostIndexSource.indexOf('\n    });', start);
    const bag = hostIndexSource.slice(start, end);
    expect(bag).toContain('evaluateOrcaTurnGate,');
  });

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
