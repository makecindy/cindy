export interface ExclusiveTurnReservation<Session> {
  readonly session: Session;
  readonly generation: number;
  /** Resolves only after the owning turn's durable end and settlement are confirmed. */
  readonly settled: Promise<void>;
  /** The turn no longer writes. A stopped turn can drain without a durable receipt. */
  readonly drained: Promise<void>;
}

type ObserveTurn<Event> = (event: Event, phase?: 'segment' | 'settled-segment') => void;

export function createExclusiveTurnReceipt<Session>(session: Session, readGeneration: () => number) {
  const { promise: settled, resolve } = Promise.withResolvers<void>();
  const { promise: drained, resolve: confirmDrained } = Promise.withResolvers<void>();
  const reservation: ExclusiveTurnReservation<Session> = {
    session, get generation() { return readGeneration(); }, settled, drained,
  };
  return { reservation, confirm: resolve, confirmDrained };
}

/** Run under the task's command and route locks. An unaccepted attempt owns its marker cleanup. */
export async function dispatchExclusiveTurn<Session, Event, Result>(options: {
  session: Session;
  signal: AbortSignal;
  check(): void;
  begin(): Promise<(() => Promise<void>) | undefined>;
  startBaseline(): Promise<unknown>;
  reserve(generation: number, observe: ObserveTurn<Event>): ExclusiveTurnReservation<Session>;
  abort(reservation: ExclusiveTurnReservation<Session>): Promise<unknown>;
  onAbortError(error: unknown): void;
  dispatch(
    session: Session,
    signal: AbortSignal,
    check: () => void,
    accept: () => void,
    reserve: (generation: number, observe: ObserveTurn<Event>) => ExclusiveTurnReservation<Session>,
  ): Promise<Result>;
}): Promise<Result> {
  const { session, signal, check } = options;
  const abandon = await options.begin();
  let accepted = false;
  let reservation: ExclusiveTurnReservation<Session> | undefined;
  try {
    check();
    await options.startBaseline();
    check();
    return await options.dispatch(session, signal, check, () => { accepted = true; }, (generation, observe) => {
      check();
      reservation = options.reserve(generation, observe);
      return reservation;
    });
  } catch (error) {
    if (accepted && reservation) {
      try { await options.abort(reservation); }
      catch (abortError) { options.onAbortError(abortError); }
    }
    throw error;
  } finally {
    if (!accepted) await abandon?.();
  }
}
