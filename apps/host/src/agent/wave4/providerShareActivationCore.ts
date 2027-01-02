import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_ACTIVATION_NOTES = {
  gate: '开关有三种结果。两条分享通道都没登记是 off：什么都不做，也不读别的证据。登记了但证据不全是 refused：同样什么都不做，并给出原因，不降级成两边都写。只有合同成对登记、分组已先切到本 Host、连上来的桌面必定与本 Host 同一个发布版本、本 Host 独占这个 profile 四条都成立才是 ready。',
  order: '每做成一步就登记怎么收回，失败、换号、换区和正常停止走同一条逆序收回，没有第二套清理。收回时某一步出错不挡后面的步骤，全部跑完再把错误一起抛出。收回时会告诉每一步这次是不是调用方要求停止：启动失败和自己发现换号都不是，不属于分享的东西那时不能碰。',
  fence: '收回一开始 live() 就是 false，写权和来宾读取当场失效，不等后面的排空。账号、代次或区一变，live() 不等通知也会变成 false；边界通知只负责把收回跑起来，要在换号落定之后发；发早了或没发，旧实例同样已失效，由下一次 retire 或 open 收走。',
  hold: 'hold 不换实例：live() 不看 hold，由写权和准入自己拒绝，解除后同一个实例继续。启动那一刻正在 hold 时证据不成立，按 refused 处理，解除后由调用方重新 open。',
  once: 'start、retire、close 重复调用都拿到同一次结果。新的 open 先等上一个实例收完；同时来两个 open 只留后一个；等待期间调了 retire 或 close、或者账号变了，这个 open 不再启动；close 之后不再 open。账号按调用 open 那一刻钉住。',
} as const;

export type ShareSwitchRefusal = 'contract-incomplete' | 'group-not-switched' | 'release-unverified' | 'desktop-not-retired';

export type ShareSwitchDecision =
  | { readonly state: 'off' }
  | { readonly state: 'ready' }
  | { readonly state: 'refused'; readonly reason: ShareSwitchRefusal };

export interface ShareSwitchFacts {
  readonly channels: readonly string[];
  declared(channel: string): boolean;
  assertGroupSwitched(): void;
  assertClientsMatchRelease(): void;
  assertDesktopRetired(): void;
}

export function decideShareSwitch(facts: ShareSwitchFacts): ShareSwitchDecision {
  const declared = facts.channels.filter(channel => facts.declared(channel));
  if (!declared.length) return { state: 'off' };
  if (declared.length !== facts.channels.length) return { state: 'refused', reason: 'contract-incomplete' };
  const evidence: ReadonlyArray<readonly [ShareSwitchRefusal, () => void]> = [
    ['group-not-switched', () => facts.assertGroupSwitched()],
    ['release-unverified', () => facts.assertClientsMatchRelease()],
    ['desktop-not-retired', () => facts.assertDesktopRetired()],
  ];
  for (const [reason, confirm] of evidence) {
    try { confirm(); } catch { return { state: 'refused', reason }; }
  }
  return { state: 'ready' };
}

export interface ShareActivationRun {
  live(): boolean;
  inScope(): boolean;
  check(): void;
  onRelease(release: (asked: boolean) => void | Promise<unknown>): void;
}

export interface ShareActivationSteps<Owner, Prepared, Ready> {
  decide(): ShareSwitchDecision;
  scope(owner: Owner): () => boolean;
  watch(owner: Owner, changed: () => void): () => void;
  prepare(owner: Owner, run: ShareActivationRun): Prepared;
  start(prepared: Prepared, owner: Owner, run: ShareActivationRun): Promise<Ready>;
  closed(): void;
  warn(message: string, error: unknown): void;
}

function refuse(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createShareActivation<Owner, Prepared extends object, Ready>(steps: ShareActivationSteps<Owner, Prepared, Ready>) {
  interface Instance { ready(): Ready | null; retire(): Promise<void> }
  let current: Instance | null = null;
  let turn = 0;
  let closing: Promise<void> | undefined;

  function assertReady(): void {
    const decision = steps.decide();
    if (decision.state !== 'ready') refuse(`Provider sharing cannot start: ${decision.state === 'refused' ? decision.reason : decision.state}`);
  }

  function create(owner: Owner, inScope: () => boolean) {
    const releases: Array<(asked: boolean) => void | Promise<unknown>> = [];
    let retired = false;
    let ready: Ready | null = null;
    let starting: Promise<Ready> | undefined;
    let retiring: Promise<void> | undefined;

    const run: ShareActivationRun = {
      inScope,
      live: () => !retired && inScope(),
      check() { if (!run.live()) refuse('The account changed while provider sharing was starting'); },
      onRelease(release) { releases.push(release); },
    };

    async function release(asked: boolean): Promise<void> {
      const errors: unknown[] = [];
      for (let next = releases.pop(); next; next = releases.pop()) {
        try {
          const work = next(asked);
          if (work) await work;
        } catch (error) { errors.push(error); }
      }
      if (current === instance) current = null;
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Provider sharing did not stop cleanly');
    }

    const instance = {
      ready: () => run.live() ? ready : null,
      retire: () => stop(true),
    };
    function stop(asked: boolean): Promise<void> {
      if (retiring) return retiring;
      retired = true;
      ready = null;
      retiring = release(asked);
      return retiring;
    }
    const abandon = (message: string) => stop(false).catch(error => { steps.warn(message, error); });

    return {
      instance,
      async prepare(): Promise<Prepared> {
        try {
          run.check();
          run.onRelease(steps.watch(owner, () => {
            if (!retired && !inScope()) void abandon('Provider sharing did not stop cleanly after the account changed');
          }));
          return steps.prepare(owner, run);
        } catch (error) {
          await abandon('Provider sharing did not roll back cleanly');
          throw error;
        }
      },
      start(prepared: Prepared): Promise<Ready> {
        return starting ??= (async () => {
          try {
            run.check();
            assertReady();
            const next = await steps.start(prepared, owner, run);
            run.check();
            ready = next;
            return next;
          } catch (error) {
            await abandon('Provider sharing did not roll back cleanly');
            throw error;
          }
        })();
      },
    };
  }

  async function open(owner: Owner) {
    const { state } = steps.decide();
    if (state === 'off') return null;
    const mine = ++turn;
    const inScope = state === 'ready' ? steps.scope(owner) : () => false;
    await current?.retire().catch(error => { steps.warn('The previous provider sharing did not stop cleanly', error); });
    if (closing || mine !== turn) refuse('Provider sharing was stopped or opened again');
    assertReady();
    const { instance, prepare, start } = create(owner, inScope);
    current = instance;
    const prepared = await prepare();
    return { ...prepared, start: () => start(prepared), retire: () => instance.retire() };
  }

  return {
    decide: () => steps.decide(),
    open,
    ready: (): Ready | null => current?.ready() ?? null,
    retire(): Promise<void> {
      turn++;
      return current?.retire() ?? Promise.resolve();
    },
    close(): Promise<void> {
      return closing ??= (async () => {
        try { await current?.retire(); } finally { steps.closed(); }
      })();
    },
  };
}
