import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  createSilentTurnGate,
  NO_SILENT_TURN_TOPICS,
  reuseSilentTurnTopics,
  type SilentTurnGate,
  type SilentTurnTopics,
} from '@cindy/maker-shared/silent-turn-fold';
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
  release(): void;
}

export function useCompanionSilentTurns({ items, hiddenTurnStarts, enabled, scope, onScreen, current, accountGeneration, deviceId }: {
  items: readonly MobileMessageRenderItem[];
  hiddenTurnStarts: ReadonlySet<string>;
  enabled: boolean;
  scope: string;
  onScreen: boolean;
  current: false | (() => boolean);
  accountGeneration: number;
  deviceId?: string;
}): { items: readonly MobileMessageRenderItem[]; control: CompanionSilentTurnsControl | undefined;
  noteTopics(topics: SilentTurnTopics | undefined): void } {
  const [noted, setNoted] = useState({ scope, topics: NO_SILENT_TURN_TOPICS });
  const topics = noted.scope === scope ? noted.topics : NO_SILENT_TURN_TOPICS;
  const noteTopics = useCallback((next: SilentTurnTopics | undefined) => setNoted(previous => {
    const known = previous.scope === scope ? previous.topics : NO_SILENT_TURN_TOPICS;
    const reused = reuseSilentTurnTopics(known, next);
    return previous.scope === scope && reused === previous.topics ? previous : { scope, topics: reused };
  }), [scope]);
  const gate = useMemo(createSilentTurnGate, [scope]);
  const leftAsOpened = useMemo(() => new Set<string>(), [scope]);
  const [releases, setReleases] = useState(0);
  const committedRef = useRef(NO_ITEMS);
  const projection = useMemo((): CompanionSilentTurnProjection | null => {
    if (!enabled) return null;
    const next = projectCompanionSilentTurns(items, gate, hiddenTurnStarts, topics);
    return { ...next, items: reuseSilentTurns(committedRef.current, next.items) };
  }, [enabled, items, hiddenTurnStarts, topics, gate, releases]);
  const heldRef = useRef(NO_TURNS);
  useLayoutEffect(() => {
    committedRef.current = projection?.items ?? NO_ITEMS;
    heldRef.current = projection?.heldTurns ?? NO_TURNS;
    if (!projection || !onScreen || !current || !current()) return;
    for (const turnId of projection.shownFinishedTurnIds) if (!gate.keepOpen(turnId)) leftAsOpened.add(turnId);
    gate.noteShown(projection.shownTurnIds);
  }, [projection, onScreen, current, gate, leftAsOpened]);

  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  useEffect(() => {
    if (onScreen) return;
    const held = new Set(heldRef.current.filter(turn => !leftAsOpened.has(turn.turnId)
      || silentTurnWasOpened(turn, accountGeneration, deviceId)).map(turn => turn.turnId));
    gate.release((projectionRef.current?.shownTurnIds ?? []).filter(turnId => !held.has(turnId)), false);
    if (!leftAsOpened.size) return;
    leftAsOpened.clear();
    setReleases(count => count + 1);
  }, [onScreen, gate, leftAsOpened, accountGeneration, deviceId]);

  const expiryTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = expiryTimers.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  const release = useCallback(() => {
    const ready = heldRef.current
      .filter(turn => !leftAsOpened.has(turn.turnId) && !silentTurnWasOpened(turn, accountGeneration, deviceId))
      .map(turn => turn.turnId);
    if (!ready.length) return;
    gate.release(ready, true);
    setReleases(count => count + 1);
    const timer = setTimeout(() => {
      expiryTimers.current.delete(timer);
      ready.forEach(gate.settle);
    }, ENTERING_EXPIRES_MS);
    expiryTimers.current.add(timer);
  }, [accountGeneration, deviceId, gate, leftAsOpened]);

  const held = Boolean(projection?.heldTurns.length);
  const control = useMemo(() => enabled ? { gate, held, release } : undefined, [enabled, gate, held, release]);
  return { items: projection?.items ?? items, control, noteTopics };
}
