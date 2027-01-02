import { CODE_HIGHLIGHT_LIMITS } from './codeHighlight';

const HIGHLIGHT_YIELD_MS = 50;

interface QueuedHighlight {
  readonly tokenCount: number;
  readonly apply: () => void;
}

const waiting: QueuedHighlight[] = [];
let claimedTokens = 0;
let scheduled = false;

function claim(tokenCount: number): boolean {
  if (claimedTokens > 0 && claimedTokens + tokenCount > CODE_HIGHLIGHT_LIMITS.maxTokens) return false;
  claimedTokens += tokenCount;
  return true;
}

function scheduleNextBudget(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    claimedTokens = 0;
    for (let next = waiting.at(-1); next && claim(next.tokenCount); next = waiting.at(-1)) {
      waiting.pop();
      next.apply();
    }
    if (claimedTokens > 0) scheduleNextBudget();
  }, HIGHLIGHT_YIELD_MS);
}

export function claimImmediateHighlight(tokenCount: number): boolean {
  if (!claim(tokenCount)) return false;
  scheduleNextBudget();
  return true;
}

export function queueHighlight(tokenCount: number, apply: () => void): () => void {
  const entry = { tokenCount, apply };
  waiting.push(entry);
  scheduleNextBudget();
  return () => {
    const index = waiting.indexOf(entry);
    if (index >= 0) waiting.splice(index, 1);
  };
}
