import { AsyncLocalStorage } from 'node:async_hooks';
import { createTaskExportDirectoryHandlers } from '../../../../desktop/src/main/task-export-settings.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { bindDeviceFileActions } from '../m10/deviceFileActions.js';
import { captureLocalRuntime, type LocalRuntimePorts } from './sessionRecordsRuntime.js';

interface DevicePorts extends LocalRuntimePorts {
  android: Parameters<typeof bindDeviceFileActions>[1]['android'];
  selfDeviceId(): string | null;
}

function unavailable(): never {
  throwIpcError('PERMISSION_DENIED', 'Local device action unavailable');
}

export function createDeviceLocalRuntime(ports: DevicePorts) {
  const account = captureLocalRuntime(ports);
  const device = ports.selfDeviceId() || unavailable();
  const directory = createTaskExportDirectoryHandlers({ chooseDirectory: unavailable });
  type Scope = ReturnType<typeof account.request>;
  const active = new AsyncLocalStorage<Scope>();
  let documents = new WeakMap<DocumentRegistration, ReturnType<typeof bind>>();
  let sequence = 0;

  function checkDevice() {
    if (ports.selfDeviceId() !== device) unavailable();
  }
  function bind(document: DocumentRegistration, generation: number) {
    const senderId = ++sequence;
    const actions = bindDeviceFileActions({ document, senderId }, {
      android: ports.android, installThemePackage: null, broadcastThemes: unavailable,
      current(id) {
        const request = active.getStore();
        if (!request || request.registration !== document || request.generation !== generation || id !== senderId) return null;
        request.assertDelivery();
        return {
          document, device, owner: account.owner, ownerGeneration: account.ownerGeneration,
          profile: account.profile, profileHoldGeneration: ports.profileHoldGeneration(),
          lease: writer,
        };
      },
    });
    return { senderId, generation, actions };
  }
  const writer = {
    profile: account.profile,
    assertCurrent() { (active.getStore() ?? unavailable()).assertCurrent(); },
  };

  async function android<T>(context: HostIpcHandlerContext, run: (
    actions: ReturnType<typeof bindDeviceFileActions>,
    caller: Parameters<ReturnType<typeof bindDeviceFileActions>['status']>[0],
  ) => Promise<T>) {
    const scope = account.request(context, checkDevice);
    const document = scope.registration;
    return scope.run(() => active.run(scope, async () => {
      let entry = documents.get(document);
      if (!entry || entry.generation !== scope.generation) {
        if (!entry) document.signal.addEventListener('abort', () => documents.delete(document), { once: true });
        entry = bind(document, scope.generation);
        documents.set(document, entry);
      }
      return run(entry.actions, {
        senderId: entry.senderId, document,
        registerReplyCheck: check => context.registerReplyCheck!(() => active.run(scope, check)),
      });
    }));
  }

  return {
    status: (ctx: HostIpcHandlerContext) => android(ctx, (actions, caller) => actions.status(caller)),
    prepareAdb: (ctx: HostIpcHandlerContext) => android(ctx, (actions, caller) => actions.prepareAdb(caller)),
    setAdbPath: (ctx: HostIpcHandlerContext, input: unknown) =>
      android(ctx, (actions, caller) => actions.setAdbPath(caller, input)),
    setDefaultDevice: (ctx: HostIpcHandlerContext, input: unknown) =>
      android(ctx, (actions, caller) => actions.setDefaultDevice(caller, input)),
    async resetExportDirectory(context: HostIpcHandlerContext) {
      const scope = account.request(context, checkDevice);
      return scope.run(() => directory.reset(scope));
    },
    retire() { account.retire(); documents = new WeakMap(); },
  };
}
