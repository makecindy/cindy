export const PROVIDER_SHARE_REOPEN_NOTES = {
  link: '设备链路在创建时就取走分享目录，所以分享只能跟着一条新链路启动。这里把“先开分享、再建链路、再启动分享”收成一处，调用方不再自己建、停链路。',
  plain: '开关关着、证据不全或正在 hold 时，当场按现有接线建链路，远程控制等不受影响，和今天的顺序一样是同步的。证据齐全时才先等分享打开。',
  reopen: '首次打开被 hold 挡下、或打开后启动没成功，都只记下来等下一次放行信号。信号到了先看证据，再打开分享，打开成功后才停旧链路、建新链路；打开又被拒时旧链路原样保留。分享已经在用时，后来的 hold 和放行都不重建。',
  fallback: '在用的链路只有两种：带着已启动的分享，或者按现有接线建。分享没能启动时，它那条链路连同已收回的目录一起换掉，退回现有接线，不留一条读不到分享目录的链路。连现有接线也没建成时把错误交给调用方，这一轮仍留着，下一次放行信号或再次开始都会重建。',
  once: '同一轮只有一个打开动作在跑。放行信号重复来只算一次；打开期间又来的信号记住，这次没成才再试一次，成了就作废。不靠计时器，也不自己反复试。',
  round: '一轮对应一次账号运行时，换号、换代、换区后旧的一轮不再打开、不再建链路；已经打开的那一份就地收回。旧的一轮收完之前，新的一轮等着。',
  retire: '停止时还在等的打开直接作废。分享在用时由统一启动入口按它的顺序停链路，其余情况这里当场停。每条链路只停一次，停掉的不会再用。关闭后不再接信号，也不再开始新的一轮。',
} as const;

export interface ShareLinkHandle {
  stop(): void | Promise<unknown>;
}

export interface ShareOpened<Directory> {
  readonly providerDirectory: Directory;
  start(): Promise<unknown>;
  retire(): Promise<void>;
}

export interface ShareReopenSteps<Directory> {
  decide(): { readonly state: 'off' | 'ready' | 'refused' };
  scope(): string | null;
  open(stopLink: () => Promise<void>): Promise<ShareOpened<Directory> | null>;
  build(directory: Directory | null): ShareLinkHandle;
  retire(): Promise<void>;
  close(): Promise<void>;
  active(): boolean;
  onReleased(listener: () => void): () => void;
  warn(message: string, error: unknown): void;
}

interface Link {
  readonly shared: boolean;
  stop(): Promise<void>;
}

interface Round {
  readonly scope: string | null;
  link: Link | null;
  wanted: boolean;
  running: Promise<void> | null;
}

export function createShareReopen<Directory>(steps: ShareReopenSteps<Directory>) {
  let current: Round | null = null;
  let draining: Promise<void> | null = null;
  let closing: Promise<void> | undefined;

  const live = (round: Round) => current === round && steps.scope() === round.scope;

  function connect(round: Round, directory: Directory | null): Link {
    const handle = steps.build(directory);
    let stopping: Promise<void> | undefined;
    const link: Link = {
      shared: directory !== null,
      stop() {
        if (round.link === link) round.link = null;
        return stopping ??= (async () => { await handle.stop(); })();
      },
    };
    return round.link = link;
  }

  async function attempt(round: Round): Promise<void> {
    if (steps.decide().state !== 'ready') return;
    let built: Link | null = null;
    let opened: ShareOpened<Directory> | null;
    try {
      opened = await steps.open(async () => { await built?.stop(); });
    } catch (error) {
      if (live(round)) steps.warn('Provider sharing did not open; waiting for this computer to be released', error);
      return;
    }
    if (!opened) return;
    const drop = (link: Link | null) => link?.stop().catch(error => { steps.warn('The previous device link did not stop cleanly', error); });
    const withdraw = () => opened.retire().catch(error => { steps.warn('Provider sharing did not roll back cleanly', error); });
    const wanted = () => live(round) && steps.decide().state === 'ready';
    if (wanted()) await drop(round.link);
    if (!wanted()) return withdraw();
    try {
      built = connect(round, opened.providerDirectory);
    } catch (error) {
      steps.warn('The device link could not carry provider sharing', error);
      return withdraw();
    }
    try {
      await opened.start();
    } catch (error) {
      if (!live(round)) return;
      steps.warn('Provider sharing did not start; waiting for this computer to be released', error);
      await drop(built);
    }
  }

  async function pump(round: Round): Promise<void> {
    try {
      await draining;
      while (round.wanted && live(round) && !steps.active()) {
        round.wanted = false;
        await attempt(round);
      }
      if (live(round) && !round.link) connect(round, null);
    } finally {
      round.running = null;
    }
  }
  const drive = (round: Round) => round.running ??= pump(round);

  const unsubscribe = steps.onReleased(() => {
    const round = current;
    if (!round || steps.active()) return;
    round.wanted = true;
    drive(round).catch(error => { steps.warn('Provider sharing could not reopen', error); });
  });

  function retire(): Promise<void> {
    const round = current;
    if (!round) return draining ?? Promise.resolve();
    current = null;
    const previous = draining;
    const plain = Promise.allSettled([round.link?.shared ? undefined : round.link?.stop()]);
    const work = (async () => {
      await previous;
      const results = [...await plain, ...await Promise.allSettled([steps.retire()])];
      results.push(...await Promise.allSettled([round.link?.stop()]));
      await round.running?.catch(() => undefined);
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Provider sharing did not stop cleanly');
    })();
    const settled = work.catch(() => undefined).finally(() => { if (draining === settled) draining = null; });
    draining = settled;
    return work;
  }

  return {
    begin(): Promise<void> {
      if (closing) return Promise.resolve();
      if (current?.running) return current.running;
      if (current?.link) return Promise.resolve();
      const round: Round = { scope: steps.scope(), link: null, wanted: steps.decide().state === 'ready', running: null };
      if (round.wanted || draining) {
        current = round;
        return drive(round);
      }
      connect(round, null);
      current = round;
      return Promise.resolve();
    },
    settled: (): Promise<void> => current?.running ?? draining ?? Promise.resolve(),
    retire,
    close(): Promise<void> {
      return closing ??= (async () => {
        unsubscribe();
        try { await retire(); } finally { await steps.close(); }
      })();
    },
  };
}

export type ShareReopen = ReturnType<typeof createShareReopen>;
