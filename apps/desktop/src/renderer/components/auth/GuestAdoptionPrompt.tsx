import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowRight, Building2, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import type { User } from '@/lib/authService';
import { cn } from '@/lib/utils';
import {
  GUEST_ADOPTION_ITEMS,
  type GuestAdoptionDecision,
  type GuestAdoptionItem,
  type GuestAdoptionOffer,
  type GuestAdoptionPhase,
  type GuestAdoptionSelection,
} from '../../../shared/guestAdoption';

export type GuestAdoptionView =
  | { kind: 'choose'; offer: GuestAdoptionOffer }
  | { kind: 'adopting'; phase: GuestAdoptionPhase | null; fraction: number; resumed: boolean }
  | { kind: 'failed' };

interface GuestAdoptionPromptProps {
  user: User | null;
  view: GuestAdoptionView;
  onDecide: (decision: GuestAdoptionDecision) => void;
  onRetry: () => void;
  onSkip: () => void;
}

const ACTION_CLASS = 'h-auto min-h-9 min-w-[96px] max-w-full whitespace-normal py-1.5';
const COUNTED_ITEMS: ReadonlySet<GuestAdoptionItem> = new Set([
  'tasks',
  'projects',
  'schedules',
  'partners',
  'customProviders',
]);

function isOrgAccount(user: User | null): boolean {
  return user?.membershipKind === 'org';
}

function initialSelection(offer: GuestAdoptionOffer, org: boolean): GuestAdoptionSelection {
  const selection = {} as GuestAdoptionSelection;
  for (const item of GUEST_ADOPTION_ITEMS) {
    selection[item] = offer.counts[item] > 0
      && (offer.reselection?.selection[item] ?? (item !== 'nativeSubscriptions' || !org));
  }
  return selection;
}

function AccountAvatar({ user }: { user: User | null }) {
  const org = isOrgAccount(user);
  const imageUrl = org ? user?.orgLogoUrl : user?.avatar;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => setImageFailed(false), [imageUrl]);
  if (imageUrl && !imageFailed) {
    return (
      <img
        src={imageUrl}
        alt=""
        className="size-9 shrink-0 rounded-full object-cover"
        onError={() => setImageFailed(true)}
      />
    );
  }
  const initial = (org ? user?.orgName : user?.name)?.trim().charAt(0).toUpperCase();
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--confirm-btn-primary-bg)] text-15 font-semibold text-[var(--confirm-btn-primary-text)]">
      {org || !initial ? <Building2 className="size-[18px]" aria-hidden /> : initial}
    </span>
  );
}

function FlowHeader({ user, moving }: { user: User | null; moving: boolean }) {
  return (
    <div className="mb-4 flex items-center gap-2 text-[var(--text-tertiary)]" aria-hidden>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
        <UserRound className="size-[18px]" />
      </span>
      <ArrowRight
        className={cn('size-4', moving && 'text-[var(--text-secondary)] motion-safe:animate-pulse')}
      />
      <AccountAvatar user={user} />
    </div>
  );
}

function ChooseView({
  user,
  offer,
  titleId,
  onDecide,
}: {
  user: User | null;
  offer: GuestAdoptionOffer;
  titleId: string;
  onDecide: (decision: GuestAdoptionDecision) => void;
}) {
  const { t } = useTranslation();
  const org = isOrgAccount(user);
  const [selection, setSelection] = useState(() => initialSelection(offer, org));
  const primaryRef = useRef<HTMLButtonElement>(null);
  const items = useMemo(
    () => GUEST_ADOPTION_ITEMS.filter((item) => offer.counts[item] > 0),
    [offer],
  );
  const anySelected = items.some((item) => selection[item]);
  const rejectedSelection = offer.reselection?.selection;
  const selectionChanged = !rejectedSelection || GUEST_ADOPTION_ITEMS.some((item) => selection[item] !== rejectedSelection[item]);
  useEffect(() => primaryRef.current?.focus(), []);

  const accept = (
    <Button
      ref={org ? undefined : primaryRef}
      size="lg"
      variant={org ? 'secondary' : 'primary'}
      palette="confirmation"
      className={ACTION_CLASS}
      disabled={!anySelected || !selectionChanged}
      onClick={() => onDecide({ accept: true, selection })}
    >
      {t('localDbGate.guestAdoption.accept')}
    </Button>
  );
  const decline = (
    <Button
      ref={org ? primaryRef : undefined}
      size="lg"
      variant={org ? 'primary' : 'secondary'}
      palette="confirmation"
      className={ACTION_CLASS}
      onClick={() => onDecide({ accept: false })}
    >
      {t('localDbGate.guestAdoption.decline')}
    </Button>
  );

  return (
    <>
      <FlowHeader user={user} moving={false} />
      <h2 id={titleId} className="text-18 font-medium text-[var(--confirm-title)]">
        {t('localDbGate.guestAdoption.title')}
      </h2>
      <p className="mt-1.5 text-14 text-[var(--confirm-desc)]" role={offer.reselection ? 'status' : undefined}>
        {offer.reselection ? t('localDbGate.guestAdoption.reselectCheckout') : t('localDbGate.guestAdoption.description')}
      </p>
      <ul className="-mx-2 mt-3.5">
        {items.map((item) => (
          <li key={item}>
            <label className="flex h-9 cursor-pointer select-none items-center gap-2.5 rounded-lg px-2 text-14 text-[var(--confirm-title)] transition-colors hover:bg-[var(--surface-hover)]">
              <Checkbox
                checked={selection[item]}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setSelection((previous) => ({ ...previous, [item]: checked }));
                }}
              />
              <span
                className={cn('min-w-0 flex-1 truncate', !selection[item] && 'text-[var(--text-secondary)]')}
              >
                {t(`localDbGate.guestAdoption.items.${item}`)}
              </span>
              {COUNTED_ITEMS.has(item) && (
                <span className="text-13 tabular-nums text-[var(--text-secondary)]">
                  {offer.counts[item]}
                </span>
              )}
              {item === 'nativeSubscriptions' && (
                <span className="text-12 text-[var(--text-tertiary)]">
                  {t('localDbGate.guestAdoption.transferNote')}
                </span>
              )}
            </label>
          </li>
        ))}
      </ul>
      <p className="mt-3.5 break-keep text-12 text-[var(--text-tertiary)] [overflow-wrap:anywhere]">{t('localDbGate.guestAdoption.hint')}</p>
      <div className="mt-5 flex flex-wrap justify-end gap-2.5">
        {org ? accept : decline}
        {org ? decline : accept}
      </div>
    </>
  );
}

function AdoptingView({
  user,
  view,
  titleId,
}: {
  user: User | null;
  view: Extract<GuestAdoptionView, { kind: 'adopting' }>;
  titleId: string;
}) {
  const { t } = useTranslation();
  const percent = Math.round(Math.min(1, Math.max(0, view.fraction)) * 100);
  return (
    <>
      <FlowHeader user={user} moving />
      <h2 id={titleId} className="text-18 font-medium text-[var(--confirm-title)]">
        {t(view.resumed ? 'localDbGate.guestAdoption.resumingTitle' : 'localDbGate.guestAdoption.adoptingTitle')}
      </h2>
      <p className="mt-1.5 text-14 text-[var(--confirm-desc)]">
        {t('localDbGate.guestAdoption.adoptingDescription')}
      </p>
      <div
        className="mt-5"
        role="progressbar"
        aria-label={t('localDbGate.guestAdoption.progressLabel')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]">
          <div
            className="h-full rounded-full bg-[var(--text-primary)] transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-2 flex justify-between gap-3 text-12 text-[var(--text-secondary)]" aria-live="polite">
          <span>{t(`localDbGate.guestAdoption.phase.${view.phase ?? 'copying'}`)}</span>
          <span className="tabular-nums">{percent}%</span>
        </div>
      </div>
    </>
  );
}

function FailedView({
  user,
  titleId,
  onRetry,
  onSkip,
}: {
  user: User | null;
  titleId: string;
  onRetry: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation();
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => retryRef.current?.focus(), []);
  return (
    <>
      <FlowHeader user={user} moving={false} />
      <h2 id={titleId} className="text-18 font-medium text-[var(--confirm-title)]">
        {t('localDbGate.guestAdoption.failedTitle')}
      </h2>
      <p className="mt-1.5 text-14 text-[var(--confirm-desc)]">
        {t('localDbGate.guestAdoption.failedDescription')}
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2.5">
        <Button size="lg" variant="secondary" palette="confirmation" className={ACTION_CLASS} onClick={onSkip}>
          {t('localDbGate.guestAdoption.skip')}
        </Button>
        <Button
          ref={retryRef}
          size="lg"
          variant="primary"
          palette="confirmation"
          className={ACTION_CLASS}
          onClick={onRetry}
        >
          {t('localDbGate.guestAdoption.retry')}
        </Button>
      </div>
    </>
  );
}

export function GuestAdoptionPrompt({ user, view, onDecide, onRetry, onSkip }: GuestAdoptionPromptProps) {
  const titleId = useId();
  return (
    <div
      className="fixed inset-0 z-fullscreen flex items-center justify-center p-8"
      style={{ background: 'var(--surface)', WebkitAppRegion: 'drag' } as CSSProperties}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={view.kind === 'adopting' || undefined}
        className="modal-panel w-full max-w-[400px] select-none p-5"
        style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
      >
        {view.kind === 'choose' ? (
          <ChooseView user={user} offer={view.offer} titleId={titleId} onDecide={onDecide} />
        ) : view.kind === 'adopting' ? (
          <AdoptingView user={user} view={view} titleId={titleId} />
        ) : (
          <FailedView user={user} titleId={titleId} onRetry={onRetry} onSkip={onSkip} />
        )}
      </section>
    </div>
  );
}
