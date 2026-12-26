import { AsyncLocalStorage } from 'node:async_hooks';
import { createCloudLoginDocumentCore, type CloudLoginDocumentPorts, type LoginDocument } from '../cloud-settings-client/cloudLoginDocumentCore.js';
import { CloudClientError } from '../cloud-settings-client/transport.js';
import type { CloudLoginAction } from '../../shared/cloudInstanceLogin.js';
import type { CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';

type Target = NonNullable<CloudLoginWindowState['target']>;
type Authority = ReturnType<CloudLoginDocumentPorts['captureAuthority']>;

export function createCloudLoginWindowAdapter<S extends { id: number }>(ports: {
  login: CloudLoginDocumentPorts['login'];
  attemptFetch: typeof fetch;
  authority(): Authority;
  candidates(opener: LoginDocument, check: () => void): ReturnType<CloudLoginDocumentPorts['candidates']>;
  isOpener(sender: S): boolean;
  revision(sender: S): number;
  completed(sender: S): void;
  manager: {
    nextGeneration(): number;
    present(sender: S, target: Target, generation: number, check: () => void): S;
    assertCurrent(sender: S, generation: number): Target;
    assertSender(sender: S): void;
    focus(): void;
    reset(): void;
    controller: { markRendererReady(sender: S): unknown };
  };
}) {
  const documents = new WeakMap<LoginDocument, S>();
  const scope = new AsyncLocalStorage<{ document: LoginDocument; authority?: Authority }>();
  const changed = (): never => { throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED'); };
  const senderFor = (document: LoginDocument) => {
    document.assertCurrent();
    return documents.get(document) ?? changed();
  };
  const openerFor = (doc: LoginDocument) => {
    const sender = senderFor(doc);
    if (!ports.isOpener(sender)) changed();
    return sender;
  };
  const { manager } = ports;
  const core = createCloudLoginDocumentCore({
    login: ports.login, attemptFetch: ports.attemptFetch,
    assertOpener: openerFor,
    captureAuthority() {
      const local = ports.authority(), host = scope.getStore()?.authority;
      return {
        assertCurrent() { local.assertCurrent(); host?.assertCurrent(); },
        assertWritable() { local.assertWritable(); host?.assertWritable(); },
      };
    },
    candidates: (_device, check) => ports.candidates(scope.getStore()!.document, check),
    nextGeneration: () => manager.nextGeneration(),
    show(target, generation) {
      const opener = scope.getStore()!.document;
      const sender = manager.present(openerFor(opener), target, generation, opener.assertCurrent);
      const revision = ports.revision(sender);
      return { id: sender.id, revision, assertCurrent() {
        if (ports.revision(sender) !== revision) changed();
        manager.assertCurrent(sender, generation);
      } };
    },
    focus: () => manager.focus(),
    ready: doc => manager.controller.markRendererReady(senderFor(doc)),
    hide: () => manager.reset(),
    completed: doc => ports.completed(openerFor(doc)),
  });

  return {
    identify(sender: S, document: LoginDocument): LoginDocument {
      document.assertCurrent();
      if (sender.id !== document.id || ports.revision(sender) !== document.revision) changed();
      documents.set(document, sender);
      return document;
    },
    invalidate: core.invalidate,
    forDocument(document: LoginDocument, authority?: Authority) {
      const sender = senderFor(document);
      function run<T>(fn: () => T, opener = false) {
        senderFor(document);
        authority?.assertCurrent();
        if (opener) openerFor(document);
        else manager.assertSender(sender);
        return scope.run({ document, authority }, fn);
      }
      return {
        open: (device: string) => run(() => core.open(document, device), true),
        ready: () => run(() => core.ready(document)),
        close: (epoch: number) => run(() => core.close(document, epoch)),
        start: (epoch: number) => run(() => core.start(document, epoch)),
        end: (epoch: number, handle: string) => run(() => core.end(document, epoch, handle)),
        dispatch: (epoch: number, handle: string, action: CloudLoginAction) =>
          run(() => core.dispatch(document, epoch, handle, action)),
        poll: (epoch: number, handle: string) => run(() => core.poll(document, epoch, handle)),
      };
    },
  };
}

export type CloudLoginWindowSource = Pick<ReturnType<typeof createCloudLoginWindowAdapter>, 'forDocument'>;
