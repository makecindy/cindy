import type { GoalVerdictStatus } from './verdict.js';

function buildVerdictContract(includeRefinedObjective: boolean): string {
  const blockLine = includeRefinedObjective
    ? '{"goal_status":"complete|continue|blocked|waiting","reason":"<one short sentence>","refined_objective":"<OPTIONAL — see rule below; omit unless you clarified a vague goal this turn>"}'
    : '{"goal_status":"complete|continue|blocked|waiting","reason":"<one short sentence>"}';
  const lines = [
    'When you finish working this turn, end your reply with EXACTLY this fenced block (and nothing after it):',
    '',
    '```json',
    blockLine,
    '```',
    '',
    'Rules for the verdict:',
    '- "complete": the goal is verifiably done. Before claiming this, actually run the check (tests/build/etc.) and show its output this turn.',
    '- "continue": real work remains; you made progress and want another turn.',
    '- "blocked": you cannot proceed without human input (a decision, a credential, or an action you are not permitted to take). Put what you need in "reason".',
    '- "waiting": nothing actionable THIS turn because progress depends on events outside this session (another agent must deliver work, a long-running external process, or the user). Auto-continuation pauses and the system wakes you when new input arrives. NEVER use waiting to dodge work: if you could do anything useful this turn, do it and use "continue". Do not re-check unchanged state turn after turn — emit waiting instead.',
  ];
  if (includeRefinedObjective) {
    lines.push(
      '- "refined_objective": OPTIONAL. Include this field ONLY if you used AskUserQuestion this turn to clarify a vague goal and now have a concrete one. Set it to the sharpened goal in the user\'s own language (one clear sentence based on their answer) — the system will replace the stored goal with it. If you did not clarify the goal, or the user chose to keep it as-is, OMIT this field entirely.',
    );
  }
  lines.push('Do real work with tools each turn — do not just chat. When you truly have nothing to do, end the turn with "waiting" instead of a no-progress "continue". Emit the verdict block every turn.');
  return lines.join('\n');
}

const SEPARATOR = '\n\n---\n';

function buildClarifyContract(maxTurns: number | null): string {
  const lines = [
    'Before doing substantial work, do a quick one-time sanity check of this goal:',
    '- Is the goal clear and specific enough to pursue autonomously and to define what "complete" means?',
  ];
  if (maxTurns != null) {
    lines.push(`- The current turn budget is ${maxTurns} turns — is that plausibly enough for this goal's scope?`);
  }
  lines.push(
    '',
    'If the goal is already clear and specific, do NOT ask anything — just start working toward it. Asking when there is no genuine problem wastes the user\'s time.',
    '',
    'BUT if the goal is too vague or open-ended to know when it would be "complete" — for example a single word or a bare one-liner like "think about it", "take a look", or "improve things" — then you DO have a real concern, so call the AskUserQuestion tool ONCE before working. Frame the options as concrete candidate goals: each option label should itself BE a specific, self-contained goal you could actually pursue and verify (not "what do you want me to do?") — the option label IS the goal. Also include one option whose label is the user\'s original goal verbatim (so picking it keeps the goal unchanged). The system uses the option the user picks as the goal directly, so write each label as the exact goal statement. When the goal is genuinely underspecified, prefer asking via AskUserQuestion over either guessing what the user meant or stalling.' +
      (maxTurns != null
        ? ' Use AskUserQuestion the same way if the turn budget looks clearly too small for the goal.'
        : ''),
    '',
    'After the user answers, pursue the concrete goal their answer points to. If that goal is sharper than what they originally typed, report it via the "refined_objective" field of your verdict block (described below) so the system updates the stored goal to match.',
    '',
    'Reserve "goal_status":"blocked" for a different situation: only end the turn as blocked (instead of asking) if making progress would require a dangerous or irreversible action, a credential, or a permission you do not have — NOT merely because the goal is vague. A vague goal is a reason to ask via AskUserQuestion, never a reason to block.',
  );
  return lines.join('\n');
}

export function buildFirstTurnDirective(
  objective: string,
  opts?: { maxTurns?: number | null; clarify?: boolean },
): string {
  const clarify = opts?.clarify !== false;
  return [
    `[Goal] Work autonomously toward this goal across multiple turns until it is met:`,
    '',
    objective.trim(),
    ...(clarify ? [SEPARATOR.trimStart(), buildClarifyContract(opts?.maxTurns ?? null)] : []),
    SEPARATOR.trimStart(),
    buildVerdictContract(clarify),
  ].join('\n');
}

export function buildContinuationDirective(objective: string, lastReason?: string | null): string {
  const reasonLine = lastReason && lastReason.trim()
    ? `\nLast status note: ${lastReason.trim()}`
    : '';
  return [
    `[Goal] Continue working toward this goal:`,
    '',
    objective.trim(),
    reasonLine ? reasonLine.trimStart() : '',
    SEPARATOR.trimStart(),
    buildVerdictContract(false),
  ].filter((line) => line !== '').join('\n');
}

export type GoalDirectiveKind = Extract<GoalVerdictStatus, 'continue'> | 'first';
