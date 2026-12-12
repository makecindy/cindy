/**
 * Goal 裁决解析 —— 纯函数,零依赖,可独立单测。
 *
 * GoalController 每轮结束后,从 agent 的"最终 assistant 文本"里**用代码确定性**
 * 解析出一个裁决(complete / continue / blocked),决定要不要再续一轮。
 * 这是"裁决机制 = Agent 自评 + 代码解析"方案的代码侧:模型只负责按约定吐一个
 * JSON 块(自由发挥的部分),是否续跑、何时停由本文件 + controller 的代码保证
 * (规则 9:能用代码做确定性判断就别甩给 prompt)。
 *
 * 约定:agent 在回复末尾输出一个 fenced JSON 块:
 *   ```json
 *   {"goal_status":"complete"|"continue"|"blocked","reason":"<short>"}
 *   ```
 * 解析策略对"模型没完全照格式"做了容错(见 parseVerdict 注释)。
 */

/** 合法的裁决状态(与 directive.ts 里写给模型的约定一致)。 */
export type GoalVerdictStatus = 'complete' | 'continue' | 'blocked' | 'waiting';

export interface GoalVerdict {
  status: GoalVerdictStatus;
  reason: string;
  refinedObjective?: string;
}

const VALID_STATUS = new Set<GoalVerdictStatus>(['complete', 'continue', 'blocked', 'waiting']);

function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] != null) blocks.push(m[1].trim());
  }
  return blocks;
}

function tryParseVerdict(candidate: string): GoalVerdict | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const status = obj.goal_status;
  if (typeof status !== 'string' || !VALID_STATUS.has(status as GoalVerdictStatus)) {
    return null;
  }
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  const refinedRaw = typeof obj.refined_objective === 'string' ? obj.refined_objective.trim() : '';
  const refinedObjective = refinedRaw !== '' ? refinedRaw : undefined;
  return { status: status as GoalVerdictStatus, reason, ...(refinedObjective ? { refinedObjective } : {}) };
}

export function parseVerdict(finalText: string | null | undefined): GoalVerdict | null {
  if (!finalText || typeof finalText !== 'string') return null;

  const fenced = extractFencedBlocks(finalText);
  let last: GoalVerdict | null = null;
  for (const block of fenced) {
    const v = tryParseVerdict(block);
    if (v) last = v;
  }
  if (last) return last;

  const bareRe = /\{[^{}]*"goal_status"[^{}]*\}/gi;
  let m: RegExpExecArray | null;
  let lastBare: GoalVerdict | null = null;
  while ((m = bareRe.exec(finalText)) !== null) {
    const v = tryParseVerdict(m[0]);
    if (v) lastBare = v;
  }
  return lastBare;
}
