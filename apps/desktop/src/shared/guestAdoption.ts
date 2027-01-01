export const GUEST_ADOPTION_ITEMS = [
  'tasks',
  'projects',
  'schedules',
  'memory',
  'partners',
  'customProviders',
  'nativeSubscriptions',
] as const;

export type GuestAdoptionItem = (typeof GUEST_ADOPTION_ITEMS)[number];
export type GuestAdoptionSelection = Record<GuestAdoptionItem, boolean>;
export type GuestAdoptionCounts = Record<GuestAdoptionItem, number>;

export interface GuestAdoptionOffer {
  counts: GuestAdoptionCounts;
  reselection?: { reason: 'unmigrated-checkout'; selection: GuestAdoptionSelection };
}

export type GuestAdoptionDecision =
  | { accept: false }
  | { accept: true; selection: GuestAdoptionSelection };

export type GuestAdoptionRequest = GuestAdoptionDecision | { observe: true };

export const GUEST_ADOPTION_OBSERVE: GuestAdoptionRequest = { observe: true };

export function isGuestAdoptionObserve(
  request: GuestAdoptionRequest | undefined,
): request is { observe: true } {
  return request !== undefined && 'observe' in request;
}

export const GUEST_ADOPTION_DECISION_REQUIRED = 'GUEST_ADOPTION_DECISION_REQUIRED';
export const GUEST_ADOPTION_FAILED = 'GUEST_ADOPTION_FAILED';
export const GUEST_ADOPTION_FAILED_MESSAGE = 'guest content adoption did not finish';
export const GUEST_ADOPTION_WAITING_MESSAGE = 'guest content adoption is waiting for the main window';

export const GUEST_ADOPTION_PHASES = ['copying', 'pruning', 'files', 'finishing'] as const;
export type GuestAdoptionPhase = (typeof GUEST_ADOPTION_PHASES)[number];

export interface GuestAdoptionProgress {
  dataOwnerId: string;
  ownerGeneration: number;
  phase: GuestAdoptionPhase;
  fraction: number;
  resumed: boolean;
}

export function isGuestAdoptionProgress(value: unknown): value is GuestAdoptionProgress {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as GuestAdoptionProgress).dataOwnerId === 'string' &&
    typeof (value as GuestAdoptionProgress).ownerGeneration === 'number' &&
    (GUEST_ADOPTION_PHASES as readonly string[]).includes((value as GuestAdoptionProgress).phase) &&
    typeof (value as GuestAdoptionProgress).fraction === 'number' &&
    typeof (value as GuestAdoptionProgress).resumed === 'boolean'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseGuestAdoptionSelection(value: unknown): GuestAdoptionSelection | null {
  if (!isRecord(value)) return null;
  const selection = {} as GuestAdoptionSelection;
  for (const item of GUEST_ADOPTION_ITEMS) {
    if (typeof value[item] !== 'boolean') return null;
    selection[item] = value[item];
  }
  return selection;
}

export function parseGuestAdoptionDecision(value: unknown): GuestAdoptionDecision | null {
  if (!isRecord(value) || typeof value.accept !== 'boolean') return null;
  if (!value.accept) return { accept: false };
  const selection = parseGuestAdoptionSelection(value.selection);
  if (!selection || !GUEST_ADOPTION_ITEMS.some((item) => selection[item])) return null;
  return { accept: true, selection };
}

export function parseGuestAdoptionRequest(value: unknown): GuestAdoptionRequest | null {
  if (isRecord(value) && value.observe === true && Object.keys(value).length === 1) return { observe: true };
  return parseGuestAdoptionDecision(value);
}

export function parseGuestAdoptionOffer(value: unknown): GuestAdoptionOffer | null {
  if (!isRecord(value) || !isRecord(value.counts)) return null;
  const counts = {} as GuestAdoptionCounts;
  for (const item of GUEST_ADOPTION_ITEMS) {
    const count = value.counts[item];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
    counts[item] = count;
  }
  const reselection = value.reselection;
  if (isRecord(reselection) && reselection.reason === 'unmigrated-checkout') {
    const selection = parseGuestAdoptionSelection(reselection.selection);
    if (selection) return { counts, reselection: { reason: reselection.reason, selection } };
  }
  return { counts };
}
