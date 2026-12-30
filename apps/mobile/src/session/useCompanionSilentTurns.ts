import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  createSilentTurnGate,
  NO_SILENT_TURN_TOPICS,
  reuseSilentTurnTopics,
  type SilentTurnGate,
  type SilentTurnTopics,
} from '@cindy/maker-shared/silent-turn-fold';
import { recallCompanionChat, rememberCompanionChat } from './companionChatMemory';
import {
  projectCompanionSilentTurns,
  reuseSilentTurns,
  silentTurnWasOpened,
  type CompanionSilentTurnProjection,
} from './companionSilentTurns';
import type { MobileMessageRenderItem, MobileSilentTurn } from './messageRenderModel';

const NO_ITEMS: readonly MobileMessageRenderItem[] = [];
const NO_TURNS: MobileSilentTurn[] = [];
const ENTERING_EXPIRES_MS = 1000;

export interface CompanionSilentTurnsControl {
  gate: SilentTurnGate;
  held: boolean;
  setRevealedAt(at: number): void;
  release(beforeFolding?: () => void): void;
  leave(): readonly MobileMessageRenderItem[];
}

export function useCompanionSilentTurns({ items, hiddenTurnStarts, enabled, scope, onScreen, detached, accountGeneration, deviceId }: {
  items: readonly MobileMessageRenderItem[];
  hiddenTurnStarts: ReadonlySet<string>;
  enabled: boolean;
  scope: string;
  onScreen: boolean;
  detached: boolean;
  accountGeneration: number;
  deviceId?: string;
}): { items: readonly MobileMessageRenderItem[]; control: CompanionSilentTurnsControl | undefined;
  noteTopics(topics: SilentTurnTopics | undefined): void } {
  const [noted, setNoted] = useState<{ scope: string; topics: SilentTurnTopics } | null>(null);
  const remembered = useMemo(() => recallCompanionChat(scope).topics ?? NO_SILENT_TURN_TOPICS, [scope]);
  const topics = noted?.scope === scope ? noted.topics : remembered;
  const gate = useMemo(createSilentTurnGate, [scope]);
  const leftAsOpened = useMemo(() => new Set<string>(), [scope]);
  const reveal = useMemo(() => ({ at: Number.POSITIVE_INFINITY }), [scope]);
  const [releases, setReleases] = useState(0);
  const committedRef = useRef(NO_ITEMS);
  const projection = useMemo((): CompanionSilentTurnProjection | null => {
    if (!enabled) return null;
    const next = projectCompanionSilentTurns(items, gate, hiddenTurnStarts, topics);
    return { ...next, items: reuseSilentTurns(committedRef.current, next.items) };
  }, [enabled, items, hiddenTurnStarts, topics, gate, releases]);
  const heldRef = useRef(NO_TURNS);
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const noteShown = useCallback(() => {
    const shown = projectionRef.current;
    if (!shown || !onScreen || detached || Date.now() < reveal.at) return;
    for (const turnId of shown.shownFinishedTurnIds) if (!gate.keepOpen(turnId)) leftAsOpened.add(turnId);
    gate.noteShown(shown.shownTurnIds);
  }, [onScreen, detached, gate, leftAsOpened, reveal]);
  useLayoutEffect(() => {
    committedRef.current = projection?.items ?? NO_ITEMS;
    heldRef.current = projection?.heldTurns ?? NO_TURNS;
    noteShown();
  }, [projection, noteShown]);
  const setRevealedAt = useCallback((at: number) => {
    reveal.at = at;
    noteShown();
  }, [noteShown, reveal]);
  const noteTopics = useCallback((next: SilentTurnTopics | undefined) => {
    noteShown();
    const reused = reuseSilentTurnTopics(recallCompanionChat(scope).topics ?? NO_SILENT_TURN_TOPICS, next);
    rememberCompanionChat(scope, { topics: reused });
    setNoted(previous => previous?.scope === scope && reused === previous.topics ? previous : { scope, topics: reused });
  }, [scope, noteShown]);

  useEffect(() => {
    if (onScreen) return;
    const held = new Set(heldRef.current.map(turn => turn.turnId));
    gate.release((projectionRef.current?.shownTurnIds ?? []).filter(turnId => !held.has(turnId)), false);
  }, [onScreen, gate]);

  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const sourceRef = useRef({ items, hiddenTurnStarts });
  sourceRef.current = { items, hiddenTurnStarts };
  const leave = useCallback(() => {
    const kept = new Set(mountedRef.current
      ? heldRef.current.filter(turn => silentTurnWasOpened(turn, accountGeneration, deviceId)).map(turn => turn.turnId) : []);
    gate.release((projectionRef.current?.shownTurnIds ?? []).filter(turnId => !kept.has(turnId)), false);
    leftAsOpened.clear();
    if (mountedRef.current) setReleases(count => count + 1);
    const { items: rows, hiddenTurnStarts: starts } = sourceRef.current;
    return reuseSilentTurns(committedRef.current,
      projectCompanionSilentTurns(rows, gate, starts, recallCompanionChat(scope).topics).items);
  }, [scope, gate, leftAsOpened, accountGeneration, deviceId]);

  const expiryTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = expiryTimers.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  const release = useCallback((beforeFolding?: () => void) => {
    const ready = heldRef.current
      .filter(turn => !leftAsOpened.has(turn.turnId) && !silentTurnWasOpened(turn, accountGeneration, deviceId))
      .map(turn => turn.turnId);
    if (!ready.length) return;
    beforeFolding?.();
    gate.release(ready, true);
    setReleases(count => count + 1);
    const timer = setTimeout(() => {
      expiryTimers.current.delete(timer);
      ready.forEach(gate.settle);
    }, ENTERING_EXPIRES_MS);
    expiryTimers.current.add(timer);
  }, [accountGeneration, deviceId, gate, leftAsOpened]);

  const waiting = projection?.heldTurns.flatMap(turn => leftAsOpened.has(turn.turnId) ? [] : [turn.turnId]).join() ?? '';
  const control = useMemo(() => enabled ? { gate, held: waiting !== '', setRevealedAt, release, leave } : undefined,
    [enabled, gate, waiting, setRevealedAt, release, leave]);
  return { items: projection?.items ?? items, control, noteTopics };
}
