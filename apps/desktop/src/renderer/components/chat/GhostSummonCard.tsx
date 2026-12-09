import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Ghost, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { PluginReviewEditor, PluginReviewStar } from '@/features/plugin/PluginReviewEditor';
import { useChatSessionFile } from './ChatSessionFileContext';
import { CARD_EXPAND_TOGGLE_EVENT } from './GhostToolCard';
import { cn } from '@/lib/utils';
import { SHARE_SOURCE_ATTR } from '@/lib/shareConversationImage';
import { Badge } from '@/components/ui/badge';
import { Collapse } from '@/components/ui/collapse';
import {
  commandDirectiveSegments,
  mentionDirectiveSegments,
  type GhostDirectiveDisplay,
  type GhostDirectiveSegment,
} from '@/cindy-brain/ghostCommand';
import {
  hostCapabilityDirectiveSegments,
  type HostCapabilityDirectiveDisplay,
} from '@/cindy-brain/hostCapabilityInvocation';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { isValidGhostId, type InstalledGhost } from '../../../shared/ghost';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import {
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  installedGhostLogicalIdentity,
  installedGhostStoragePart,
  parsePluginInstanceId,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
  pluginStoragePart,
} from '../../../shared/pluginIdentity';

export interface GhostCallSummary {
  ghostIds: ReadonlySet<string>;
  pendingGhostIds: ReadonlySet<string>;
  running: boolean;
}

export const GhostFulfillmentContext = createContext<ReadonlyMap<string, GhostCallSummary>>(
  new Map(),
);

function GhostSummonReview({ ghosts, children }: { ghosts: Array<{ name: string; ghost?: InstalledGhost }>; children: ReactNode }) {
  const { t } = useTranslation();
  const { localConfirmed } = useChatSessionFile();
  const reducedMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [flight, setFlight] = useState<{
    kind: 'open' | 'close' | 'saved';
    five: boolean;
    points: { x: number; y: number; filled: boolean }[];
  } | null>(null);
  const entrance = useRef<HTMLButtonElement>(null);
  const ratingRow = useRef<HTMLDivElement | null>(null);
  const opening = useRef(false);
  const openCycle = useRef(0);
  const cycle = openCycle.current;
  const eligible = localConfirmed
    ? ghosts.flatMap(({ name, ghost }) => ghost && ghost.publishingSource?.kind !== 'local'
      ? [{ name, instanceId: installedGhostStoragePart(ghost), version: ghost.manifest.version }] : [])
    : [];
  const target = eligible.find(ghost => ghost.instanceId === selected) ?? eligible[0];
  const label = t(open ? 'settings.ghosts.reviews.collapse' : 'settings.ghosts.reviews.open');
  const play = useCallback((kind: NonNullable<typeof flight>['kind']) => {
    const anchor = entrance.current?.getBoundingClientRect();
    const radios = ratingRow.current?.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
    const selectedIndex = radios ? [...radios].findIndex(button => button.getAttribute('aria-checked') === 'true') : -1;
    const points = !reducedMotion && anchor && radios
      ? [...radios].map((button, index) => {
        const rect = button.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2 - anchor.left - anchor.width / 2,
          y: rect.top + rect.height / 2 - anchor.top - anchor.height / 2,
          filled: index <= selectedIndex,
        };
      }) : [];
    setFlight({ kind, points, five: selectedIndex === 4 });
  }, [reducedMotion]);
  const bindRatingRow = useCallback((row: HTMLDivElement | null) => {
    ratingRow.current = row;
    if (row && opening.current) {
      opening.current = false;
      play('open');
    }
  }, [play]);
  useEffect(() => {
    if (!flight) return;
    const duration = reducedMotion ? 80 : flight.kind === 'saved' ? 460 : 310;
    const timer = window.setTimeout(() => setFlight(null), duration);
    return () => window.clearTimeout(timer);
  }, [flight, reducedMotion]);
  const close = (kind: 'close' | 'saved') => {
    if (cycle !== openCycle.current) return;
    openCycle.current++;
    opening.current = false;
    if (kind === 'saved') {
      entrance.current?.dispatchEvent(new CustomEvent(CARD_EXPAND_TOGGLE_EVENT, { bubbles: true }));
    }
    if (ratingRow.current?.closest('.plugin-review-collapse')?.contains(document.activeElement)) {
      entrance.current?.focus({ preventScroll: true });
    }
    play(kind);
    setOpen(false);
  };
  const toggle = () => {
    if (open) {
      close('close');
      return;
    }
    openCycle.current++;
    setOpen(true);
    if (ratingRow.current) play('open');
    else {
      setFlight(null);
      opening.current = true;
    }
  };
  const fadingOut = reducedMotion && !open && !!flight && flight.kind !== 'open';
  const showPanel = Boolean(target) && (open || fadingOut);
  return <>
    <div className="plugin-review-trigger-row flex max-w-full items-center justify-between gap-1.5">
      <div className="min-w-0">{children}</div>
      {target ? <Tip text={label}>
        <Button ref={entrance} size="sm" variant="secondary" tone="quiet" className={cn('plugin-review-motion relative w-7 shrink-0 px-0', flight && 'z-10')} type="button"
          aria-label={label} aria-expanded={open} data-scroll-disclosure-header="" onClick={toggle}>
          <span className="plugin-review-trigger-glyph">
            <Star size={14} aria-hidden="true" />
          </span>
          {flight ? <span key={`${cycle}:${flight.kind}`} className="plugin-review-flight" data-review-flight={flight.kind}
            data-reduced={reducedMotion || undefined} data-five-stars={flight.five || undefined} aria-hidden="true">
            {flight.points.map(({ x, y, filled }, index) => <span key={index} className="plugin-review-satellite" data-review-tone={index + 1}
              style={{
                '--review-path': `path("M 0 0 Q ${x * 0.72} ${y * 0.18} ${x} ${y}")`,
                '--review-i': index,
              } as CSSProperties}>
              <PluginReviewStar filled={filled} />
            </span>)}
            {flight.kind === 'saved' ? <>
              <span className="plugin-review-saved-star"><Star size={14} fill="currentColor" /></span>
              {!reducedMotion ? <span className="plugin-review-saved-arc">
                <svg viewBox="0 0 32 32" width="30" height="30" fill="none">
                  <circle cx="16" cy="16" r="13" pathLength="100" stroke="currentColor" strokeWidth="1.4" strokeDasharray="74 26" strokeLinecap="round" />
                </svg>
              </span> : null}
            </> : null}
          </span> : null}
        </Button>
      </Tip> : null}
    </div>
    <Collapse open={showPanel} openAfterPaint className="plugin-review-motion plugin-review-collapse" data-review-flight={flight?.kind}
      data-reduced={reducedMotion || undefined} inert={(!open && Boolean(target)) || undefined}
      aria-hidden={!open || undefined}>
      {showPanel && target ? <div className="mt-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
        {eligible.length > 1 ? <div role="group" aria-label={t('settings.ghosts.reviews.choosePlugin')} className="mb-3 flex flex-wrap gap-1.5">
          {eligible.map(ghost => <Button key={ghost.instanceId} type="button" size="sm" variant="secondary"
            tone={ghost.instanceId === target.instanceId ? undefined : 'quiet'} aria-pressed={ghost.instanceId === target.instanceId}
            onClick={() => setSelected(ghost.instanceId)}>{ghost.name}</Button>)}
        </div> : null}
        <PluginReviewEditor key={target.instanceId} request={{ instanceId: target.instanceId }}
          installedVersion={target.version} name={target.name}
          onRatingRow={bindRatingRow} onSaved={() => close('saved')} />
      </div> : null}
    </Collapse>
  </>;
}

export function hasGhostSummonFulfillment(
  fulfilledIds: ReadonlySet<string> | undefined,
  ghostId: string,
): boolean {
  if (!fulfilledIds) return false;
  if (fulfilledIds.has(ghostId)) return true;
  return (
    isValidGhostId(ghostId) &&
    fulfilledIds.has(pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId })))
  );
}

export type GhostSummonDisplay =
  GhostDirectiveDisplay | HostCapabilityDirectiveDisplay | { kind: 'semantic'; ghostIds: string[] };

function DirectiveSegments({
  segments,
  systemClassName,
  injectedClassName,
}: {
  segments: GhostDirectiveSegment[];
  systemClassName: string;
  injectedClassName: string;
}) {
  return (
    <div className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[1.5]">
      {segments.map((seg, idx) => (
        <span key={idx} className={seg.injected ? injectedClassName : systemClassName}>
          {seg.text}
        </span>
      ))}
    </div>
  );
}

const SEAL_CLOSE_MS = 600;
const SEAL_SETTLE_MS = 900;

type SealPhase = 'running' | 'closing' | 'settling' | 'done';

function SummonSeal({
  iconDataUrl,
  running,
  fulfilled,
}: {
  iconDataUrl: string | null;
  running?: boolean;
  fulfilled?: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const [phase, setPhase] = useState<SealPhase>(running ? 'running' : 'done');
  const livedRunningRef = useRef(Boolean(running));
  useEffect(() => {
    if (running) {
      livedRunningRef.current = true;
      setPhase('running');
      return;
    }
    if (!livedRunningRef.current) return undefined;
    if (reducedMotion) {
      livedRunningRef.current = false;
      setPhase('done');
      return undefined;
    }
    setPhase('closing');
    const settleTimer = window.setTimeout(() => setPhase('settling'), SEAL_CLOSE_MS);
    const doneTimer = window.setTimeout(() => setPhase('done'), SEAL_CLOSE_MS + SEAL_SETTLE_MS);
    return () => {
      window.clearTimeout(settleTimer);
      window.clearTimeout(doneTimer);
    };
  }, [running, reducedMotion]);

  const spinning = phase === 'running' || phase === 'closing';
  const closed = phase !== 'running';
  const showTick = Boolean(fulfilled) && (phase === 'settling' || phase === 'done');

  return (
    <span className="relative flex h-[26px] w-[26px] shrink-0 items-center justify-center">
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-0',
          spinning && 'summon-seal-spin',
        )}
      >
        <svg viewBox="0 0 40 40" aria-hidden="true" className="h-full w-full">
          <circle
            className="summon-seal-arc"
            cx="20"
            cy="20"
            r="19"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            opacity={closed ? 0.55 : 0.45}
            pathLength="100"
            strokeDasharray={closed ? '100 0' : '83 17'}
            strokeLinecap="round"
            transform="rotate(120 20 20)"
          />
          <circle
            className="summon-seal-arc"
            cx="20"
            cy="20"
            r="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            opacity={closed ? 0.28 : 0.22}
            pathLength="100"
            strokeDasharray={closed ? '100 0' : '39 61'}
            strokeLinecap="round"
            transform="rotate(-40 20 20)"
          />
        </svg>
      </span>
      {fulfilled && phase === 'settling' && (
        <span
          aria-hidden="true"
          className="summon-seal-halo pointer-events-none absolute inset-0 rounded-full border"
          style={{ borderColor: 'var(--card-status-done)' }}
        />
      )}
      {iconDataUrl ? (
        <img
          src={iconDataUrl}
          alt=""
          draggable={false}
          className="h-4 w-4 rounded-full object-cover"
        />
      ) : (
        <Ghost size={12} strokeWidth={1.75} aria-hidden="true" />
      )}
      {showTick && (
        <span
          aria-hidden="true"
          className={cn(
            'absolute -bottom-px -right-px flex h-[11px] w-[11px] items-center justify-center rounded-full',
            'border border-[var(--msg-user-bg)]',
            livedRunningRef.current && 'summon-seal-tick-pop',
          )}
          style={{ backgroundColor: 'var(--card-status-done)' }}
        >
          <Check
            size={7}
            strokeWidth={3}
            className="text-[var(--completion-badge-fg)]"
            aria-hidden="true"
          />
        </span>
      )}
    </span>
  );
}

export function GhostSummonCard({
  directive,
  running,
  messageClientId,
  commandNamespace,
  className,
}: {
  directive: GhostSummonDisplay;
  running?: boolean;
  messageClientId?: string;
  commandNamespace?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const installedGhosts = useInstalledGhosts();
  const ghostByInstanceId = (ghostId: string) => {
    if (isValidGhostId(ghostId)) return undefined;
    const physical = findInstalledGhostByInstanceId(installedGhosts, ghostId);
    if (physical) return physical;
    const identity = parsePluginInstanceId(ghostId);
    return identity ? findInstalledGhostByIdentity(installedGhosts, identity) : undefined;
  };
  const directiveNamespace =
    directive.kind === 'command' && directive.namespace !== undefined
      ? directive.namespace
      : commandNamespace === '@root'
        ? null
        : commandNamespace;
  const commandIdentity =
    directive.kind === 'command' &&
    (directiveNamespace === null ||
      (typeof directiveNamespace === 'string' && isValidPluginNamespace(directiveNamespace))) &&
    isValidGhostId(directive.ghostId)
      ? { namespace: directiveNamespace, ghostId: directive.ghostId }
      : null;

  const commandInstanceId = commandIdentity ? pluginStoragePart(commandIdentity) : null;
  const ghostForDirective = (ghostId: string) => commandIdentity && ghostId === commandIdentity.ghostId
    ? findInstalledGhostByIdentity(installedGhosts, commandIdentity)
    : ghostByInstanceId(ghostId);
  const iconByGhostId = (ghostId: string): string | null =>
    ghostByInstanceId(ghostId)?.iconDataUrl ?? null;
  const fulfillment = useContext(GhostFulfillmentContext);
  const calls = messageClientId ? fulfillment.get(messageClientId) : undefined;
  const fulfilledIds = calls?.ghostIds;
  const matchesCall = (ids: ReadonlySet<string> | undefined, ghostId: string) => {
    if (!ids) return false;
    if (commandIdentity && commandInstanceId && ghostId === commandIdentity.ghostId) {
      if (ids.has(commandInstanceId)) return true;
      if (ids.has(pluginInstallStoragePart(pluginNewInstallRelId(commandIdentity)))) return true;
      const matches = installedGhosts.filter((ghost) => ghost.manifest.id === commandIdentity.ghostId);
      const match = matches.length === 1 ? matches[0] : undefined;
      return Boolean(match && ids.has(commandIdentity.ghostId) &&
        installedGhostLogicalIdentity(match).namespace === commandIdentity.namespace);
    }
    if (hasGhostSummonFulfillment(ids, ghostId)) return true;
    const ghost = ghostForDirective(ghostId);
    return ghost ? ids.has(pluginStoragePart(installedGhostLogicalIdentity(ghost))) : false;
  };
  if (directive.kind === 'mention' && !fulfilledIds?.size) {
    const soloIcon =
      directive.ghosts.length === 1 ? iconByGhostId(directive.ghosts[0].ghostId) : null;
    const names = directive.ghosts.map((g) => g.name).join(t('chat.ghostSummon.listSeparator'));
    return (
      <div {...{ [SHARE_SOURCE_ATTR]: '' }} className="flex max-w-full flex-col items-end gap-1.5 [&>.plugin-review-collapse]:-mt-1.5 [&>.plugin-review-collapse>div>div]:mt-3.5">
        <GhostSummonReview ghosts={directive.ghosts.map(ghost => ({ name: ghost.name, ghost: ghostForDirective(ghost.ghostId) }))}>
        <button
          type="button"
          aria-expanded={expanded}
          title={t(
            expanded ? 'chat.ghostSummon.collapseAria' : 'chat.ghostSummon.mentionExpandAria',
          )}
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            'inline-flex max-w-full cursor-pointer items-center gap-1.5',
            'rounded-full border px-2.5 py-1 text-11',
            'transition-colors hover:text-foreground focus-visible:outline-none',
            'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
          )}
          style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
        >
          {soloIcon ? (
            <img
              src={soloIcon}
              alt=""
              draggable={false}
              className="h-[14px] w-[14px] shrink-0 rounded-full object-cover"
            />
          ) : (
            <Ghost size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          )}
          <span className="min-w-0 truncate">{t('chat.ghostSummon.mention', { names })}</span>
        </button>
        </GhostSummonReview>
        <Collapse open={expanded} className="-mt-1.5" innerClassName="pt-1.5">
          <div
            className="max-w-full rounded-xl border px-3 py-2"
            style={{ borderColor: 'var(--border-default)' }}
          >
            <div className="mb-1.5 text-xs leading-[1.5]" style={{ color: 'var(--text-tertiary)' }}>
              {t('chat.ghostSummon.legend')}
            </div>
            <DirectiveSegments
              segments={mentionDirectiveSegments(directive.ghosts)}
              systemClassName="text-[var(--text-tertiary)]"
              injectedClassName="text-[var(--text-secondary)]"
            />
          </div>
        </Collapse>
      </div>
    );
  }

  const isCommand = directive.kind === 'command';
  const isHostCapability = directive.kind === 'host-capability';
  const selectedGhosts: Array<{ name: string; ghostId: string; command?: string }> = isCommand
    ? [{ name: directive.name, ghostId: directive.ghostId, command: directive.command }]
    : isHostCapability
      ? [{ name: directive.name, ghostId: directive.ghostId }]
      : directive.kind === 'mention'
        ? directive.ghosts
        : directive.ghostIds.map((id) => {
            const g = ghostByInstanceId(id);
            return {
              name: g?.manifest.name ?? parsePluginInstanceId(id)?.ghostId ?? id,
              ghostId: id,
              ...(g?.manifest.command ? { command: g.manifest.command } : {}),
            };
          });
  const cardGhosts = !isHostCapability && fulfilledIds?.size
    ? [...fulfilledIds].map((id) => {
        const selected = selectedGhosts.find((g) => matchesCall(new Set([id]), g.ghostId));
        const ghost = selected ? ghostForDirective(selected.ghostId) : ghostByInstanceId(id);
        return {
          ...(selected ?? { name: ghost?.manifest.name ?? parsePluginInstanceId(id)?.ghostId ?? id, ghostId: id }),
          installedGhost: ghost,
        };
      })
    : selectedGhosts.map((g) => ({ ...g, installedGhost: ghostForDirective(g.ghostId) }));
  if (cardGhosts.length === 0) return null;
  const installedGhost = cardGhosts[0].installedGhost;
  const directiveGhost =
    selectedGhosts.length === 1 ? ghostForDirective(selectedGhosts[0].ghostId) : undefined;
  const versionLabel = directiveGhost
    ? `v${directiveGhost.manifest.version.replace(/^v/i, '')}`
    : null;
  const cardNames = cardGhosts.map((g) => g.name).join(t('chat.ghostSummon.listSeparator'));
  const badgeCommand = selectedGhosts.length === 1 ? selectedGhosts[0].command : undefined;
  const segments = isCommand
    ? commandDirectiveSegments(directive)
    : isHostCapability
      ? hostCapabilityDirectiveSegments(directive)
      : directive.kind === 'mention'
        ? mentionDirectiveSegments(directive.ghosts)
        : null;
  const anyFulfilled = !isHostCapability && Boolean(fulfilledIds?.size);
  const allReturned = anyFulfilled && !calls?.pendingGhostIds.size;
  const callRunning = Boolean(running) && !isHostCapability && Boolean(calls?.pendingGhostIds.size);
  const statusText = isHostCapability
    ? t('chat.ghostSummon.status.selected')
    : callRunning
      ? t('chat.ghostSummon.status.running')
      : anyFulfilled
        ? t('chat.ghostSummon.status.called')
        : t('chat.ghostSummon.status.selected');

  return (
    <div {...{ [SHARE_SOURCE_ATTR]: '' }} className={cn('max-w-full', className)}>
      <GhostSummonReview ghosts={isHostCapability ? [] : cardGhosts.map(ghost => ({ name: ghost.name, ghost: ghost.installedGhost }))}>
      <button
        type="button"
        aria-expanded={expanded}
        title={t(
          expanded
            ? 'chat.ghostSummon.collapseAria'
            : isCommand
              ? 'chat.ghostSummon.expandAria'
              : isHostCapability
                ? 'chat.ghostSummon.hostCapabilityExpandAria'
                : directive.kind === 'mention'
                  ? 'chat.ghostSummon.mentionExpandAria'
                  : 'chat.ghostSummon.semanticExpandAria',
        )}
        onClick={() => setExpanded((v) => !v)}
        className={cn(
          'group flex max-w-full cursor-pointer select-none items-center gap-2 text-left',
          'focus-visible:rounded-lg focus-visible:outline-none focus-visible:ring-2',
          'focus-visible:ring-[var(--focus-ring-soft)]',
        )}
      >
        <SummonSeal
          iconDataUrl={installedGhost?.iconDataUrl ?? null}
          running={callRunning}
          fulfilled={allReturned}
        />
        <span
          className="min-w-0 truncate text-xs font-medium transition-colors group-hover:text-[var(--text-primary)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {cardNames}
        </span>
        <span className="shrink-0 text-xs" style={{ color: 'var(--text-tertiary)' }}>
          {statusText}
        </span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={cn('shrink-0 opacity-60 transition-transform', expanded && 'rotate-180')}
        />
      </button>
      </GhostSummonReview>
      <Collapse open={expanded}>
        <div
          className="mt-2 rounded-xl border px-3 py-2.5"
          style={{ borderColor: 'var(--border-default)' }}
        >
          {(badgeCommand || versionLabel) && (
            <div className="mb-2 flex items-center gap-2">
              {badgeCommand && (
                <Badge mono>
                  ${badgeCommand}
                </Badge>
              )}
              {versionLabel && (
                <span
                  className="shrink-0 font-mono text-11 leading-none"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {versionLabel}
                </span>
              )}
            </div>
          )}
          {segments ? (
            <>
              <div className="mb-1 text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                {t(
                  isCommand
                    ? 'chat.ghostSummon.directiveLabel'
                    : isHostCapability
                      ? 'chat.ghostSummon.hostCapabilityDirectiveLabel'
                      : 'chat.ghostSummon.mentionDirectiveLabel',
                )}
              </div>
              <div
                className="mb-1.5 text-xs leading-[1.5]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {t(
                  isHostCapability
                    ? 'chat.ghostSummon.hostCapabilityLegend'
                    : 'chat.ghostSummon.legend',
                )}
              </div>
              <DirectiveSegments
                segments={segments}
                systemClassName="text-[var(--text-tertiary)]"
                injectedClassName="text-[var(--text-primary)]"
              />
            </>
          ) : (
            <div className="text-xs leading-[1.5]" style={{ color: 'var(--text-tertiary)' }}>
              {t('chat.ghostSummon.semanticNote')}
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}
