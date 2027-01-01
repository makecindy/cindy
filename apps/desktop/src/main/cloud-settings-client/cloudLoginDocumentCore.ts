import { AsyncLocalStorage } from 'node:async_hooks';
import { createCloudInstanceLogin, type CloudLoginDependencies } from './login.js';
import { CloudClientError, createCloudClientHttp } from './transport.js';
import type { CloudInstanceLoginView, CloudLoginAction } from '../../shared/cloudInstanceLogin.js';
import type { CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';

type Target = NonNullable<CloudLoginWindowState['target']>;
export interface LoginDocument {
  readonly id: number;
  readonly revision: number;
  assertCurrent(): void;
}
export interface CloudLoginDocumentPorts {
  assertOpener(document: LoginDocument): void;
  candidates(deviceId: string, check: () => void): Promise<readonly (Target & { loginRequired: boolean })[]>;
  captureAuthority(): { assertCurrent(): void; assertWritable(): void };
  nextGeneration?(): number;
  show(target: Target, generation: number): LoginDocument;
  focus(document: LoginDocument): void;
  ready(document: LoginDocument): void;
  hide(document: LoginDocument): void;
  completed(opener: LoginDocument): void;
  attemptFetch: typeof fetch;
  login: CloudLoginDependencies;
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
}

export function createCloudLoginDocumentCore(ports: CloudLoginDocumentPorts) {
  interface Binding {
    epoch: number;
    target: Target;
    opener: LoginDocument;
    window: LoginDocument;
    authority: ReturnType<CloudLoginDocumentPorts['captureAuthority']>;
  }
  let active: Binding | undefined;
  let request = 0;
  let generation = 0;
  const operations = new AsyncLocalStorage<() => void>();
  const cancellations = new Map<string, Promise<void>>();
  const running = new Set<{ handle: string }>();
  const deps = ports.login;
  const beforeOperation = () => {
    const check = operations.getStore();
    if (!check) changed();
    check();
  };
  const attemptTransport = createCloudClientHttp((url, options) => {
    beforeOperation();
    return ports.attemptFetch(url, options);
  });
  const engine = createCloudInstanceLogin({
    ...deps,
    loginAuth: device => {
      beforeOperation();
      const auth = deps.loginAuth?.(device);
      if (!auth) throw new CloudClientError('CLOUD_SETTINGS_NOT_READY');
      const client = auth.client;
      return { ...auth, client: {
        getProviders: (...args) => { beforeOperation(); return client.getProviders(...args); },
        discover: (...args) => { beforeOperation(); return client.discover(...args); },
        discoverSsoOrg: (...args) => { beforeOperation(); return client.discoverSsoOrg(...args); },
        requestCode: (...args) => { beforeOperation(); return client.requestCode(...args); },
      } };
    },
    openExternal: deps.openExternal && (url => { beforeOperation(); return deps.openExternal!(url); }),
    http: {
      request: (identity, path, method, body, signal, inner) => {
        if (path === '/instance-login/api/attempts' && method === 'POST') {
          return attemptTransport.request(identity, path, method, body, signal, inner);
        }
        beforeOperation();
        return deps.http.request(identity, path, method, body, signal, Object.assign(() => inner(), { beforeDispatch: beforeOperation }));
      },
      cancelLogin: (base, id, secret) => {
        const key = JSON.stringify([base, id]);
        let pending = cancellations.get(key);
        if (!pending) {
          pending = Promise.resolve().then(() => deps.http.cancelLogin?.(base, id, secret))
            .finally(() => cancellations.delete(key));
          cancellations.set(key, pending);
        }
        return pending;
      },
    },
  });
  function check(b: Binding, doc: LoginDocument, epoch: number) {
    if (active !== b || b.epoch !== epoch || doc.id !== b.window.id || doc.revision !== b.window.revision) changed();
    doc.assertCurrent();
    b.window.assertCurrent();
    b.authority.assertCurrent();
  }
  function binding(doc: LoginDocument, epoch: number) {
    if (!active) return changed();
    check(active, doc, epoch);
    return active;
  }
  function windowIsCurrent(b: Binding) {
    try {
      b.window.assertCurrent();
      return true;
    } catch { return false; }
  }
  function live(b: Binding) {
    try {
      b.authority.assertCurrent();
      b.opener.assertCurrent();
      return windowIsCurrent(b);
    } catch { return false; }
  }
  function retire(b: Binding) {
    if (active !== b) return;
    active = undefined;
    request++;
    running.clear();
    engine.invalidate();
    ports.hide(b.window);
  }
  function cleanupBinding(doc: LoginDocument, epoch: number, bindingIsCurrent: (b: Binding) => boolean) {
    const b = active;
    if (!b || epoch < generation) return;
    if (b.epoch !== epoch || b.window.id !== doc.id) return changed();
    if (!bindingIsCurrent(b)) {
      retire(b);
      return;
    }
    check(b, doc, epoch);
    return b;
  }
  async function advance(doc: LoginDocument, epoch: number, handle: string, action?: CloudLoginAction) {
    const b = binding(doc, epoch);
    const authority = ports.captureAuthority();
    const operation = { handle };
    running.add(operation);
    const current = () => {
      check(b, doc, epoch);
      if (!running.has(operation)) changed();
      authority.assertCurrent();
    };
    const writable = () => { current(); authority.assertWritable(); };
    try {
      if (action) writable();
      const caller = { id: doc.id, assertCurrent: current };
      const view = await operations.run(writable, () =>
        action ? engine.dispatch(caller, handle, action) : engine.poll(caller, handle));
      current();
      if (view.complete) {
        retire(b);
        authority.assertCurrent();
        b.opener.assertCurrent();
        ports.assertOpener(b.opener);
        ports.completed(b.opener);
      }
      return view;
    } finally { running.delete(operation); }
  }
  return {
    async open(opener: LoginDocument, deviceId: string) {
      const id = ++request;
      const authority = ports.captureAuthority();
      const current = () => {
        if (id !== request) changed();
        opener.assertCurrent();
        ports.assertOpener(opener);
        authority.assertWritable();
      };
      current();
      const candidates = (await ports.candidates(deviceId, current)).filter(t => t.deviceId === deviceId);
      current();
      if (candidates.length !== 1) changed();
      const { name, ordinal, loginRequired } = candidates[0]!;
      if (!loginRequired) throw new CloudClientError('CLOUD_SETTINGS_CONFLICT');
      const previous = active;
      if (previous && previous.target.deviceId === deviceId && previous.opener.id === opener.id &&
          previous.opener.revision === opener.revision && live(previous)) {
        ports.focus(previous.window);
        return;
      }
      if (previous) retire(previous);
      opener.assertCurrent();
      authority.assertWritable();
      const target = { deviceId, name, ordinal };
      const epoch = ports.nextGeneration ? Math.max(generation + 1, ports.nextGeneration()) : ++generation;
      generation = epoch;
      const window = ports.show(target, epoch);
      active = { epoch, target, opener, window, authority };
    },
    ready(doc: LoginDocument): CloudLoginWindowState {
      const b = binding(doc, generation);
      ports.captureAuthority().assertWritable();
      ports.ready(doc);
      return { generation: b.epoch, target: { ...b.target } };
    },
    close(doc: LoginDocument, epoch: number) {
      const b = cleanupBinding(doc, epoch, live);
      if (b) {
        ports.captureAuthority().assertWritable();
        retire(b);
      }
    },
    async start(doc: LoginDocument, epoch: number): Promise<CloudInstanceLoginView> {
      const b = binding(doc, epoch);
      const authority = ports.captureAuthority();
      const current = () => { check(b, doc, epoch); authority.assertWritable(); };
      const view = await operations.run(current, () => engine.start({ id: doc.id, assertCurrent: current }, b.target.deviceId));
      check(b, doc, epoch);
      authority.assertCurrent();
      return view;
    },
    async end(doc: LoginDocument, epoch: number, handle: string) {
      const b = cleanupBinding(doc, epoch, windowIsCurrent);
      if (!b) return;
      ports.captureAuthority().assertWritable();
      for (const op of running) if (op.handle === handle) running.delete(op);
      await engine.close({ id: doc.id, assertCurrent: () => check(b, doc, epoch) }, handle);
    },
    poll: (doc: LoginDocument, epoch: number, handle: string) => advance(doc, epoch, handle),
    dispatch: (doc: LoginDocument, epoch: number, handle: string, action: CloudLoginAction) => advance(doc, epoch, handle, action),
    invalidate() {
      request++;
      if (active) retire(active);
    },
  };
}
