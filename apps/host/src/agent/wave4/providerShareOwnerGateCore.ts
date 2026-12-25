import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProviderShareReshareDecision } from '../../../../desktop/src/main/device-link/providerShareReshareDecideCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { ShareOwnerHandle } from './providerShareLifecycleCore.js';

export const PROVIDER_SHARE_OWNER_GATE_NOTES = {
  scope: '7b B10 休眠前置：只包属主写（建链、撤链、批准、拒绝、成员状态、成员备注）和转分享决定这七个动作，其余动作原样放行；不注册通道、不起计时器、不新增常驻写者。',
  view: '每个请求文档第一次走到这里时 openView 一份写闸视图，文档的 registration.signal 中止时 release；远控入站的每个请求另开一份视图，请求结束即释放。两种入口的视图互不相干，一边释放只中止自己那边在途的事务。',
  check: '请求开始时写闸不在 open（交接进行中、交接被拒停在 blocked 或已关闭）或视图已释放就拒绝。提交前每次核对依次是调用方检查（发起方、文档、钉住的授权）、写闸仍为 open 且代次与请求开始时相同且视图仍开、本请求从视图捕获的写权 grant.check()。服务器写由属主写核心把这份核对交到服务器客户端发出前的 beforeDispatch，所以交接一开始（关闸并换代）还没发出的建链、撤链、批准、拒绝和成员状态写都不会发出，交接完成后也不会用旧代次发出。交接不等已经发出的服务器写。旧接口的撤链、批准、拒绝和成员状态在服务器返回后只按属主核对收尾，照常按返回结果结清，回执因代次已换被拒，不重做；建链返回后的核对仍是这份核对，交接落在途中时报错，链接留在服务器上，下一次刷新可见，由属主撤回。别名路由在返回后还会再跑这份核对（以及保险库事务的核对），交接落在途中时本地不结清，由合装时的路由层决定，见证据 README。',
  committed: '已提交的标记：服务器写在属主句柄的 applyLinkRevocation、applyRequestDecision、applyMemberChange 被调用时（服务器已返回，且用的是服务器返回的状态和 authorityCommit），建链在请求清免打扰的那一刻（服务器已建好链接），成员备注和转分享决定在各自文件事务落盘之后。标记之后提交内的核对不再拦截，只剩安全收尾（撤回已批准的转分享时中止运行）；结果能否送达改由回执 reply() 判定：写闸代次未换、视图仍开、grant.receipt()（同属主只有 hold 变化时照常送达，换号、端点或策略换代时拒绝）。提交后的结果送不出去时报错，不重做。',
  files: '成员备注和转分享记录经同一个写闸实例 transact(文件, 工作, { view })，事务检查 tx.check 交给桌面 store 作为每次落盘前的核对；免打扰窗口由 providerShareApprovalWindowsCore 经同一写闸单写，建链之后的收尾不挂文档视图（见 quietAfterLink）。',
  inbound: '远控入站的建链不清本机免打扰（与桌面入站一致），由入站处理在拿到 linkId 后只给这条链接设 quietLinks；本机窗口的建链照桌面清除该模型的 quietUntil。',
  quietAfterLink: '建链之后清免打扰或设 quietLinks 属于服务器已建好链接后的收尾，与桌面一样只按分享授权（租约、hold、代次）核对、不挂文档视图：发起窗口这时关掉也照常收尾，不会留下错的免打扰窗口；hold 或换号时拒绝落盘并报错，链接留在服务器上由属主撤回。',
  abort: '转分享中止端口只在本请求已提交后放行，没有中止来源时不提供端口，让转分享本地端口在准备阶段就拒绝，不会只改记录不中止运行。',
  notes: '成员备注 store 写完后还会再核一次调用方；这次核对失败时按未提交报错，备注写入本身是幂等的（同一条备注），重试结果相同。',
  hold: '服务器客户端在响应返回后会按发出时的 hold 代次再核一次作用域，hold 落在服务器请求途中时由那里报 ProviderShareScopeChangedError，本闸不掩盖；服务器上可能已经生效，下一次刷新取回，不会自动重发。',
  requestView: 'requestView() 只在受闸命令的提交过程里可取，返回当前请求文档那一份视图（本机文档与远控入站一样），供保险库路由事务 withRoutes(check, use, view) 直接使用；每次取用都先核写闸仍为 open、代次与请求开始时相同且视图仍开，请求外、请求结束后（含请求内起的计时器和后台续跑）、文档关闭后或写闸换代后取用都报 PRECONDITION_FAILED。视图本身不随换代失效，调用方要在同一步里取用并交给 withRoutes，不能跨 await 持有。本闸不另存这份视图，视图的开启、释放和核对时机不变。',
  ended: '提交过程结束（成功或失败）就给请求打结束标记；之后即使异步上下文还带着这个请求（请求内起的计时器、后台刷新），取视图、成员备注、转分享决定、清免打扰和中止转分享都按请求外拒绝，属主句柄也不再包装。',
  handle: '受闸请求内的属主句柄逐个方法转给原句柄，参数原样透传（含 markActive 的时长与只读 usage），只在三个结清方法上先打已提交标记。',
} as const;

type Check = () => void;

export interface ShareGateGrant {
  readonly owner: string;
  check(): void;
  receipt(): void;
}

export interface ShareGateView {
  isOpen(): boolean;
  capture(): ShareGateGrant;
  release(): void;
}

export interface ShareGateTransaction<T> {
  readonly signal: AbortSignal;
  check(): void;
  committed(value: T): void;
}

export interface ShareGateReceipt<T> {
  readonly value: T;
  reply(): T;
}

export interface ShareGateWriter {
  openView(): ShareGateView;
  transact<T>(file: string, work: (tx: ShareGateTransaction<T>) => Promise<T>, options?: { view?: ShareGateView }): Promise<ShareGateReceipt<T>>;
  state(): { readonly phase: 'open' | 'blocked' | 'closed'; readonly generation: number };
}

export type ShareGatePrepared = { result: unknown } | { commit(check: Check): Promise<unknown> };

export interface ShareGateLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<ShareGatePrepared>;
}

export type ShareGateLocal = (registration: DocumentRegistration, action: string) => ShareGateLocalPort | undefined;

export type ShareGateOrigin = 'local' | 'inbound';

export type ShareReshareDecide = (id: string, decision: 'approve' | 'reject', now: number, assertCurrent: Check)
  => Promise<ProviderShareReshareDecision | null>;

export interface ShareOwnerGateSources {
  writer: ShareGateWriter;
  windows: { clearQuiet(providerId: string, check: Check): Promise<ShareGateReceipt<unknown>> };
  notes: { file(): string; set(memberId: string, note: string, assertCurrent: Check): Promise<void> };
  reshares: { file(): string; decide: ShareReshareDecide };
  abortRuns?(match: (controller: string) => boolean, key: string): Promise<void>;
}

export const PROVIDER_SHARE_GATED_ACTIONS: ReadonlySet<string> = new Set([
  'create-link', 'revoke-link', 'approve', 'reject', 'set-member', 'set-member-note', 'reshare-decide',
]);

interface Doc {
  readonly view: ShareGateView;
  readonly origin: ShareGateOrigin;
}

interface Request {
  readonly doc: Doc;
  readonly handles: WeakMap<ShareOwnerHandle, ShareOwnerHandle>;
  readonly writable: Check;
  committed: boolean;
  ended: boolean;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function outside(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share owner writes must go through the owner write gate');
}

export function createShareOwnerGate(sources: ShareOwnerGateSources) {
  const { writer } = sources;
  const requests = new AsyncLocalStorage<Request>();
  const docs = new WeakMap<DocumentRegistration, Doc>();

  function attach(registration: DocumentRegistration, origin: ShareGateOrigin): Doc {
    if (registration.signal.aborted) changed();
    const view = writer.openView();
    const doc: Doc = { view, origin };
    docs.set(registration, doc);
    registration.signal.addEventListener('abort', () => view.release(), { once: true });
    return doc;
  }

  function current(): Request | undefined {
    const request = requests.getStore();
    return request && !request.ended ? request : undefined;
  }

  function active(): Request {
    return current() ?? outside();
  }

  async function perform<T>(doc: Doc, outer: Check, commit: (check: Check) => Promise<T>): Promise<ShareGateReceipt<T>> {
    const opened = writer.state();
    if (opened.phase !== 'open' || !doc.view.isOpen()) changed();
    const grant = doc.view.capture();
    const { generation } = opened;
    const writable = () => {
      const latest = writer.state();
      if (latest.phase !== 'open' || latest.generation !== generation || !doc.view.isOpen()) changed();
    };
    const request: Request = { doc, handles: new WeakMap(), writable, committed: false, ended: false };
    const deliverable = () => {
      if (!doc.view.isOpen() || writer.state().generation !== generation) changed();
      grant.receipt();
    };
    const check = () => {
      if (request.committed) return;
      outer();
      writable();
      grant.check();
    };
    let value: T;
    try {
      value = await requests.run(request, () => commit(check));
    } finally {
      request.ended = true;
    }
    return { value, reply() { deliverable(); return value; } };
  }

  function local(inner: ShareGateLocal): ShareGateLocal {
    return (registration, action) => {
      const port = inner(registration, action);
      if (!port || !PROVIDER_SHARE_GATED_ACTIONS.has(action)) return port;
      return {
        registration: port.registration,
        assertCurrent: () => port.assertCurrent(),
        async prepare(raw, scope) {
          const doc = docs.get(port.registration) ?? attach(port.registration, 'local');
          const prepared = await port.prepare(raw, scope);
          if (!('commit' in prepared)) return prepared;
          return { commit: async check => (await perform(doc, check, inner => prepared.commit(inner))).reply() };
        },
      };
    };
  }

  function lifecycle(source: { owner(): ShareOwnerHandle | null }): { owner(): ShareOwnerHandle | null } {
    return {
      owner() {
        const live = source.owner();
        const request = current();
        if (!live || !request) return live;
        const known = request.handles.get(live);
        if (known) return known;
        const mark = () => { request.committed = true; };
        const handle: ShareOwnerHandle = {
          running: () => live.running(),
          refresh: reason => live.refresh(reason),
          complete: () => live.complete(),
          captureMemberWrite: (memberId, providerId) => live.captureMemberWrite(memberId, providerId),
          captureMemberCommit: (memberId, route) => live.captureMemberCommit(memberId, route),
          markActive: durationMs => live.markActive(durationMs),
          usage: () => live.usage(),
          applyLinkRevocation(linkId) { mark(); live.applyLinkRevocation(linkId); },
          applyRequestDecision(requestId) { mark(); live.applyRequestDecision(requestId); },
          applyMemberChange(memberId, status, proof) { mark(); live.applyMemberChange(memberId, status, proof); },
        };
        request.handles.set(live, handle);
        return handle;
      },
    };
  }

  function requestView(): ShareGateView {
    const request = active();
    request.writable();
    return request.doc.view;
  }

  function inbound(registration: DocumentRegistration): { readonly view: ShareGateView } {
    if (docs.has(registration)) changed();
    return attach(registration, 'inbound');
  }

  const approvalWindows = {
    async clearRequestQuiet(providerId: string): Promise<void> {
      const request = active();
      request.committed = true;
      if (request.doc.origin === 'inbound') return;
      await sources.windows.clearQuiet(providerId, () => undefined);
    },
  };

  const memberNotes = {
    async set(memberId: string, note: string, assertCurrent: Check): Promise<void> {
      const request = active();
      if (request.committed) changed();
      await writer.transact<void>(sources.notes.file(), async tx => {
        await sources.notes.set(memberId, note, () => { assertCurrent(); tx.check(); });
        tx.committed(undefined);
      }, { view: request.doc.view });
      request.committed = true;
    },
  };

  const reshares: { decide: ShareReshareDecide } = {
    async decide(id, decision, now, assertCurrent) {
      const request = active();
      if (request.committed) changed();
      const receipt = await writer.transact<ProviderShareReshareDecision | null>(sources.reshares.file(), async tx => {
        const decided = await sources.reshares.decide(id, decision, now, () => { assertCurrent(); tx.check(); });
        tx.committed(decided);
        return decided;
      }, { view: request.doc.view });
      if (receipt.value) request.committed = true;
      return receipt.value;
    },
  };

  const abort = sources.abortRuns;
  const abortRuns = abort && (async (match: (controller: string) => boolean, key: string) => {
    if (!current()?.committed) throwIpcError('PRECONDITION_FAILED', 'Reshare runs stop only after the decision is saved');
    await abort(match, key);
  });

  return { local, lifecycle, inbound, requestView, approvalWindows, memberNotes, reshares, ...(abortRuns ? { abortRuns } : {}) };
}

export type ShareOwnerGate = ReturnType<typeof createShareOwnerGate>;
