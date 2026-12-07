export type OrcaDispatchDelivery = 'direct' | 'queued';

export interface LeadDispatchFact {
  workerId: string;
  workerLabel: string;
  dispatchId: string;
  turnGeneration: number;
  delivery: OrcaDispatchDelivery;
  queuedMessageId?: string;
  at: number;
  instanceToken?: number;
}

const instanceTokens = new WeakMap<object, number>();
let nextInstanceToken = 1;

export function sessionInstanceToken(session: object): number {
  let token = instanceTokens.get(session);
  if (token === undefined) {
    token = nextInstanceToken++;
    instanceTokens.set(session, token);
  }
  return token;
}

interface LeadLedger {
  turnGeneration: number;
  facts: LeadDispatchFact[];
  remindedGeneration: number | null;
  remindedClaims: Map<string, number>;
  instanceToken?: number;
}

const ledgers = new Map<string, LeadLedger>();
const FACT_RETENTION_MS = 24 * 60 * 60 * 1000;
const CLAIM_REMINDER_RETENTION_MS = 30 * 60 * 1000;
const MAX_FACTS = 200;

function ledgerFor(leadSessionId: string): LeadLedger {
  let ledger = ledgers.get(leadSessionId);
  if (!ledger) {
    ledger = {
      turnGeneration: 0,
      facts: [],
      remindedGeneration: null,
      remindedClaims: new Map(),
    };
    ledgers.set(leadSessionId, ledger);
  }
  return ledger;
}

function observeGeneration(ledger: LeadLedger, turnGeneration: number): void {
  if (turnGeneration >= ledger.turnGeneration) {
    ledger.turnGeneration = turnGeneration;
    return;
  }
  ledgersReset(ledger);
  ledger.turnGeneration = turnGeneration;
}

function ledgersReset(ledger: LeadLedger): void {
  ledger.facts = [];
  ledger.remindedGeneration = null;
  ledger.instanceToken = undefined;
}

export function noteLeadDispatchFact(leadSessionId: string, fact: LeadDispatchFact): void {
  const ledger = ledgerFor(leadSessionId);
  if (
    fact.instanceToken !== undefined &&
    ledger.instanceToken !== undefined &&
    fact.instanceToken !== ledger.instanceToken
  ) {
    ledgersReset(ledger);
    ledger.turnGeneration = fact.turnGeneration;
  }
  if (fact.instanceToken !== undefined) ledger.instanceToken = fact.instanceToken;
  ledger.facts.push(fact);
  const cutoff = Date.now() - FACT_RETENTION_MS;
  ledger.facts = ledger.facts.filter((entry) => entry.at >= cutoff);
  if (ledger.facts.length > MAX_FACTS) ledger.facts.splice(0, ledger.facts.length - MAX_FACTS);
}

export function dropLeadDispatchFact(leadSessionId: string, dispatchId: string): void {
  const ledger = ledgers.get(leadSessionId);
  if (!ledger) return;
  ledger.facts = ledger.facts.filter((fact) => fact.dispatchId !== dispatchId);
}

export function dispatchFactsForTurn(
  leadSessionId: string,
  turnGeneration: number,
): LeadDispatchFact[] {
  const ledger = ledgerFor(leadSessionId);
  observeGeneration(ledger, turnGeneration);
  const cutoff = Date.now() - FACT_RETENTION_MS;
  ledger.facts = ledger.facts.filter((fact) => fact.at >= cutoff);
  return [...ledger.facts];
}

export function forgetLeadDispatchLedger(leadSessionId: string): void {
  ledgers.delete(leadSessionId);
}

export interface UnbackedDispatchClaim {
  kind: 'wake-kind';
  token: string;
  label: string;
}

const WAKE_KIND_PATTERN =
  /\bwake_kind\s*[=:]\s*`?([A-Za-z][A-Za-z0-9_-]*)(?![A-Za-z0-9_-])(?!\.(?=[A-Za-z0-9_$]))(?![([{<;={'")])\s*`?/g;

const ISSUED_WAKE_KINDS = new Set([
  'resumed',
  'already-active',
  'queued',
  'created',
  'provisioning',
  'accepted',
]);

const TS_TYPE_NAME_TOKENS = new Set([
  'string',
  'number',
  'boolean',
  'object',
  'unknown',
  'any',
  'void',
  'never',
  'symbol',
  'bigint',
]);

export function findUnbackedDispatchClaim(text: string): UnbackedDispatchClaim | null {
  for (const match of text.matchAll(WAKE_KIND_PATTERN)) {
    const token = match[1]!.toLowerCase();
    if (ISSUED_WAKE_KINDS.has(token)) continue;
    if (TS_TYPE_NAME_TOKENS.has(token)) continue;
    return { kind: 'wake-kind', token, label: 'wake_kind' };
  }
  return null;
}

export function consumeDispatchClaimReminder(
  leadSessionId: string,
  turnGeneration: number,
  claim?: { kind: string; token: string },
): boolean {
  const ledger = ledgerFor(leadSessionId);
  observeGeneration(ledger, turnGeneration);
  if (ledger.remindedGeneration === turnGeneration) return false;
  const now = Date.now();
  if (claim) {
    const key = `${claim.kind}:${claim.token}`;
    const last = ledger.remindedClaims.get(key);
    if (last !== undefined && now - last < CLAIM_REMINDER_RETENTION_MS) return false;
    ledger.remindedClaims.set(key, now);
    for (const [k, at] of ledger.remindedClaims) {
      if (now - at >= CLAIM_REMINDER_RETENTION_MS) ledger.remindedClaims.delete(k);
    }
  }
  ledger.remindedGeneration = turnGeneration;
  return true;
}

export function resetDispatchClaimState(leadSessionId?: string): void {
  if (leadSessionId) ledgers.delete(leadSessionId);
  else ledgers.clear();
}
