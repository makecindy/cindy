import { randomUUID } from 'node:crypto';

import { normalizeAccountRateLimitSnapshot } from '@cindy/maker-core';
import type {
  AccountRateLimitWindow,
  AccountRateLimitResetCredit,
  AccountRateLimitSnapshot,
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
} from '@cindy/maker-core';
import type {
  MobileCodexRateLimitAccount,
  MobileCodexRateLimitResetCredit,
  MobileCodexRateLimitResetResult,
  MobileCodexRateLimitsResult,
} from '@cindy/maker-shared/device-link-contract';

const RESET_OFFER_TTL_MS = 10 * 60 * 1000;
const MAX_RESET_OFFERS = 64;

export interface CodexRateLimitAccountIdentity {
  email: string | null;
  accountId: string | null;
}

export interface CodexRateLimitResetServiceDeps {
  readRateLimits(): Promise<AccountRateLimitsResponse>;
  readAccountAndRateLimits?(): Promise<{
    identity: CodexRateLimitAccountIdentity;
    response: AccountRateLimitsResponse;
  } | undefined>;
  consumeResetCredit(
    params: ConsumeAccountRateLimitResetCreditParams,
    identity?: CodexRateLimitAccountIdentity,
  ): Promise<ConsumeAccountRateLimitResetCreditResponse>;
  readAccountIdentity(): Promise<CodexRateLimitAccountIdentity>;
  recordRateLimitSnapshot(snapshot: unknown, identity?: CodexRateLimitAccountIdentity): Promise<void>;
  now?: () => number;
  createIdempotencyKey?: () => string;
}

export interface CodexRateLimitResetService {
  read(automatic?: boolean): Promise<MobileCodexRateLimitsResult>;
  consume(idempotencyKey: string, stillAuthorized?: () => boolean): Promise<MobileCodexRateLimitResetResult>;
}

export type CodexRateLimitResetRejection = 'OFFER_EXPIRED' | 'ACCOUNT_CHANGED' | 'RESET_IN_PROGRESS';

export class CodexRateLimitResetRejectedError extends Error {
  constructor(
    readonly reason: CodexRateLimitResetRejection,
    message: string,
  ) {
    super(message);
    this.name = 'CodexRateLimitResetRejectedError';
  }
}

interface ResetOfferEntry {
  forCredit?: boolean;
  account: CodexRateLimitAccountIdentity;
  creditId: string | null;
  creditExpiresAt: number | null;
  validUntil: number;
  attempted: boolean;
  settled: boolean;
  pending: Promise<MobileCodexRateLimitResetResult> | null;
  result: MobileCodexRateLimitResetResult | null;
}

function displayAccount(
  identity: CodexRateLimitAccountIdentity,
  planType: string | null,
): MobileCodexRateLimitAccount {
  return {
    email: maskEmail(identity.email),
    accountId: maskAccountId(identity.accountId),
    planType,
  };
}

function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  const local = email.slice(0, at);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***${email.slice(at)}`;
}

function maskAccountId(accountId: string | null): string | null {
  if (!accountId) return null;
  return `…${accountId.slice(-6)}`;
}

function canBindResetOffer(identity: CodexRateLimitAccountIdentity): boolean {
  return Boolean(identity.email && identity.accountId);
}

function sameAccount(
  expected: CodexRateLimitAccountIdentity,
  current: CodexRateLimitAccountIdentity,
): boolean {
  return expected.email === current.email && expected.accountId === current.accountId;
}

function normalizeAvailableCount(value: unknown): number {
  const count = Number(value);
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

function availableResetCredits(
  response: AccountRateLimitsResponse,
): AccountRateLimitResetCredit[] | null {
  const credits = response.rateLimitResetCredits?.credits;
  if (credits === null || credits === undefined) return null;
  return credits.map((credit) => ({ ...credit }));
}

function displayResetCredits(
  credits: readonly AccountRateLimitResetCredit[] | null,
): MobileCodexRateLimitResetCredit[] | null {
  if (!credits) return null;
  return credits.map((credit) => ({
    status: credit.status,
    resetType: credit.resetType,
    grantedAt: credit.grantedAt,
    expiresAt: credit.expiresAt,
    title: credit.title,
    description: credit.description,
  }));
}

function displayRateLimitSnapshot(
  snapshot: AccountRateLimitSnapshot,
): MobileCodexRateLimitsResult['rateLimits'] {
  return {
    limitId: snapshot.limitId,
    limitName: snapshot.limitName,
    primary: displayRateLimitWindow(snapshot.primary),
    secondary: displayRateLimitWindow(snapshot.secondary),
    planType: snapshot.planType,
    rateLimitReachedType: snapshot.rateLimitReachedType,
  };
}

function displayRateLimitWindow(
  window: AccountRateLimitWindow | null | undefined,
): MobileCodexRateLimitsResult['rateLimits']['primary'] {
  if (!window) return window;
  return {
    usedPercent: window.usedPercent,
    windowMinutes: window.windowMinutes ?? window.windowDurationMins ?? null,
    resetsAt: window.resetsAt,
  };
}

function displayRateLimitsById(
  snapshots: AccountRateLimitsResponse['rateLimitsByLimitId'],
): MobileCodexRateLimitsResult['rateLimitsByLimitId'] {
  if (!snapshots) return null;
  return Object.fromEntries(
    Object.entries(snapshots).map(([id, snapshot]) => [id, displayRateLimitSnapshot(snapshot)]),
  );
}

function selectEarliestExpiringCredit(
  credits: readonly AccountRateLimitResetCredit[] | null,
): AccountRateLimitResetCredit | null {
  if (!credits) return null;
  return credits
    .filter((credit) => (
      credit.status === 'available'
      && credit.resetType === 'codexRateLimits'
      && typeof credit.id === 'string'
      && credit.id.trim().length > 0
    ))
    .sort((a, b) => {
      const aExpiry = a.expiresAt ?? Number.POSITIVE_INFINITY;
      const bExpiry = b.expiresAt ?? Number.POSITIVE_INFINITY;
      if (aExpiry !== bExpiry) return aExpiry - bExpiry;
      return a.grantedAt - b.grantedAt;
    })[0] ?? null;
}

export function createCodexRateLimitResetService(
  deps: CodexRateLimitResetServiceDeps,
): CodexRateLimitResetService {
  const now = deps.now ?? Date.now;
  const createIdempotencyKey = deps.createIdempotencyKey ?? randomUUID;
  const offers = new Map<string, ResetOfferEntry>();

  const pruneOffers = (): void => {
    const current = now();
    for (const [key, offer] of offers) {
      if (!offer.pending && offer.validUntil <= current) offers.delete(key);
    }
    for (const [key, offer] of offers) {
      if (offers.size < MAX_RESET_OFFERS) break;
      if (offer.pending || offer.attempted || offer.result) continue;
      offers.delete(key);
    }
  };

  const read = async (automatic = false): Promise<MobileCodexRateLimitsResult> => {
    pruneOffers();
    const combined = automatic ? await deps.readAccountAndRateLimits?.() : undefined;
    const identityBeforeRead = combined ? combined.identity : await deps.readAccountIdentity();
    const response = combined ? combined.response : await deps.readRateLimits();
    const identity = await deps.readAccountIdentity();
    if (!sameAccount(identityBeforeRead, identity)) {
      throw new CodexRateLimitResetRejectedError(
        'ACCOUNT_CHANGED',
        'Codex account changed while reading rate limits; retry after the account settles',
      );
    }
    const accountId = identity.accountId;
    const normalizedRateLimits = normalizeAccountRateLimitSnapshot(response.rateLimits);
    const mobileRateLimits = displayRateLimitSnapshot(normalizedRateLimits);
    if (accountId) {
      await deps.recordRateLimitSnapshot({
        ...normalizedRateLimits,
        source: 'codex-app-server',
        updatedAt: now(),
        accountId,
      }, identity);
    }

    const availableCount = normalizeAvailableCount(
      response.rateLimitResetCredits?.availableCount ?? 0,
    );
    const credits = availableResetCredits(response);
    const selectedCredit = selectEarliestExpiringCredit(credits);
    let resetOffer: MobileCodexRateLimitsResult['resetOffer'] = null;
    const hasEligibleCredit = credits === null || selectedCredit !== null;
    for (const [key, offer] of offers) {
      if (offer.forCredit && !offer.pending && !offer.attempted && sameAccount(offer.account, identity)
        && !credits?.some(credit => credit.id === offer.creditId && credit.status === 'available'
          && credit.resetType === 'codexRateLimits' && credit.expiresAt === offer.creditExpiresAt
          && (credit.expiresAt === null || credit.expiresAt * 1000 > now()))) offers.delete(key);
    }
    const accountOffers = [...offers.entries()].filter(([, offer]) => (
      !offer.settled && sameAccount(offer.account, identity)
    ));
    let existing = accountOffers.find(([, offer]) => offer.pending || offer.attempted)
      ?? accountOffers.find(([, offer]) => !offer.forCredit);
    if (existing && (existing[1].pending || existing[1].attempted)) {
      resetOffer = {
        idempotencyKey: existing[0],
        retryOnly: true,
        expiresAt: existing[1].creditExpiresAt,
        validUntil: existing[1].validUntil,
      };
    } else if (availableCount > 0 && hasEligibleCredit && canBindResetOffer(identity)) {
      const selectedCreditId = selectedCredit?.id ?? null;
      const selectedCreditExpiresAt = selectedCredit?.expiresAt ?? null;
      if (existing && (existing[1].creditId !== selectedCreditId
        || existing[1].creditExpiresAt !== selectedCreditExpiresAt)) {
        offers.delete(existing[0]);
        existing = undefined;
      }
      existing ??= [...offers.entries()].find(([, offer]) => !offer.settled
        && sameAccount(offer.account, identity) && offer.creditId === selectedCreditId
        && offer.creditExpiresAt === selectedCreditExpiresAt);
      if (existing) existing[1].forCredit = false;
      const idempotencyKey = existing?.[0] ?? createIdempotencyKey();
      const entry = existing?.[1] ?? {
        account: identity,
        creditId: selectedCreditId,
        creditExpiresAt: selectedCreditExpiresAt,
        validUntil: now() + RESET_OFFER_TTL_MS,
        attempted: false,
        settled: false,
        pending: null,
        result: null,
      };
      if (!existing) offers.set(idempotencyKey, entry);
      resetOffer = {
        idempotencyKey,
        expiresAt: entry.creditExpiresAt,
        validUntil: entry.validUntil,
      };
    } else if (existing) {
      offers.delete(existing[0]);
    }

    const displayedCredits = displayResetCredits(credits);
    if (displayedCredits && credits && availableCount > 0 && canBindResetOffer(identity)) {
      credits.forEach((credit, index) => {
        if (credit.status !== 'available' || credit.resetType !== 'codexRateLimits'
          || !credit.id?.trim() || (credit.expiresAt !== null && credit.expiresAt * 1000 <= now())) return;
        const row = [...offers.entries()].find(([, offer]) => (
          !offer.settled && sameAccount(offer.account, identity) && offer.creditId === credit.id
          && (offer.pending || offer.attempted || offer.creditExpiresAt === credit.expiresAt)
        ));
        const key = row?.[0] ?? createIdempotencyKey();
        const entry = row?.[1] ?? {
          forCredit: true, account: identity, creditId: credit.id,
          creditExpiresAt: credit.expiresAt, validUntil: now() + RESET_OFFER_TTL_MS,
          attempted: false, settled: false, pending: null, result: null,
        };
        if (!row) offers.set(key, entry);
        displayedCredits[index].resetOffer = {
          idempotencyKey: key, expiresAt: entry.creditExpiresAt, validUntil: entry.validUntil,
        };
      });
    }

    return {
      account: displayAccount(identity, response.rateLimits.planType ?? null),
      rateLimits: mobileRateLimits,
      rateLimitsByLimitId: displayRateLimitsById(response.rateLimitsByLimitId),
      rateLimitResetCredits: response.rateLimitResetCredits
        ? { availableCount, credits: displayedCredits }
        : null,
      resetOffer,
    };
  };

  const consume = async (idempotencyKey: string, stillAuthorized?: () => boolean): Promise<MobileCodexRateLimitResetResult> => {
    pruneOffers();
    const offer = offers.get(idempotencyKey);
    if (!offer) {
      throw new CodexRateLimitResetRejectedError(
        'OFFER_EXPIRED',
        'Codex reset offer expired; refresh usage before retrying',
      );
    }
    if (offer.result) {
      const currentAccount = await deps.readAccountIdentity();
      if (!sameAccount(offer.account, currentAccount)) {
        throw new CodexRateLimitResetRejectedError(
          'ACCOUNT_CHANGED',
          'Codex account changed; refresh usage before reading the reset result',
        );
      }
      return offer.result;
    }
    if (offer.pending) return await offer.pending;
    if ([...offers.values()].some(other => other !== offer && !other.settled
      && (other.pending || other.attempted) && sameAccount(other.account, offer.account))) {
      throw new CodexRateLimitResetRejectedError(
        'RESET_IN_PROGRESS', 'Another reset is pending; retry that same reset before choosing another',
      );
    }

    const run = (async (): Promise<MobileCodexRateLimitResetResult> => {
      const currentAccount = await deps.readAccountIdentity();
      if (!sameAccount(offer.account, currentAccount)) {
        throw new CodexRateLimitResetRejectedError(
          'ACCOUNT_CHANGED',
          'Codex account changed; refresh usage before resetting',
        );
      }
      if (stillAuthorized && !stillAuthorized()) {
        throw new CodexRateLimitResetRejectedError('OFFER_EXPIRED', 'Automatic reset settings changed');
      }
      offer.attempted = true;
      const response = await deps.consumeResetCredit({
        idempotencyKey,
        ...(offer.creditId ? { creditId: offer.creditId } : {}),
      }, currentAccount);
      offer.settled = true;
      let accountAfterConsume: CodexRateLimitAccountIdentity;
      try {
        accountAfterConsume = await deps.readAccountIdentity();
      } catch {
        offers.delete(idempotencyKey);
        throw new CodexRateLimitResetRejectedError(
          'ACCOUNT_CHANGED',
          'Could not verify the Codex account after resetting; refresh usage before continuing',
        );
      }
      if (!sameAccount(offer.account, accountAfterConsume)) {
        offers.delete(idempotencyKey);
        throw new CodexRateLimitResetRejectedError(
          'ACCOUNT_CHANGED',
          'Codex account changed while resetting; refresh usage before continuing',
        );
      }
      let rateLimits: MobileCodexRateLimitsResult | null = null;
      try {
        rateLimits = await read();
      } catch {
      }
      const result = { outcome: response.outcome, rateLimits };
      offer.result = result;
      return result;
    })();
    offer.pending = run;
    try {
      return await run;
    } finally {
      offer.pending = null;
    }
  };

  return { read, consume };
}
