import { ipcMain, net, type IpcMainInvokeEvent } from 'electron';
import { WecomGroupNotificationCore, parseTestMessage, type FetchLike, type SecretStore } from './wecomGroupNotificationCore.js';
export { __testing, type WecomGroupNotificationPublisher, type WecomGroupNotificationState } from './wecomGroupNotificationCore.js';
import {
  captureImAccountGeneration,
  ImAccountScopeClosedError,
  isImAccountGenerationCurrent,
  runInImAccountGeneration,
} from './im/accountBoundary';
import { ownerScopedImSecrets, removeOwnerScopedImSecretStrict } from './im/ownerScopedStorage';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { cloudManagementExecution, registerCloudDomainCall } from './host-settings/managementCalls.js';

export class WecomGroupNotificationService extends WecomGroupNotificationCore {
  constructor(fetchImpl: FetchLike = (input, init) => net.fetch(input, init), secrets: SecretStore = ownerScopedImSecrets) {
    super(fetchImpl, secrets, secrets === ownerScopedImSecrets ? name => removeOwnerScopedImSecretStrict(name) : undefined);
  }
}

type Origin = IpcMainInvokeEvent | NonNullable<ReturnType<typeof cloudManagementExecution>>;
export interface NotificationDelegate extends Pick<WecomGroupNotificationCore,
  'inspectEnabledPreference' | 'commitEnabledPreference' | 'publishMarkdown'> {
  invoke(channel: string, args: unknown[], origin: Origin): Promise<unknown>;
  start?(): void | Promise<void>;
  retire(): Promise<void>;
}

const local = new WecomGroupNotificationService();
const pending = new Set<Promise<unknown>>();
let delegate: NotificationDelegate | null | undefined;
let transferring = false;
let retiring: NotificationDelegate | undefined;

function owner() {
  if (transferring || delegate === null) throw new ImAccountScopeClosedError();
  return delegate ?? local;
}

function track<T>(work: Promise<T>) {
  pending.add(work);
  const done = () => pending.delete(work);
  void work.then(done, done);
  return work;
}

export async function handoverWecomNotifications(next: NotificationDelegate | null | undefined) {
  if (transferring) throw new ImAccountScopeClosedError();
  if (delegate === next && !retiring) return;
  transferring = true;
  try {
    await Promise.allSettled([...pending]);
    retiring ??= delegate ?? undefined;
    if (retiring) await retiring.retire();
    else await local.drain();
    retiring = next ?? undefined;
    await next?.start?.();
    retiring = undefined;
    delegate = next;
  } catch (error) {
    delegate = null;
    throw error;
  } finally { transferring = false; }
}

export const wecomNotificationPreferences = {
  inspectEnabledPreference: () => owner().inspectEnabledPreference(),
  commitEnabledPreference: (...args: Parameters<typeof local.commitEnabledPreference>) => owner().commitEnabledPreference(...args),
};

export const wecomNotificationPublisher = {
  async publishMarkdown(markdown: string) { await track(owner().publishMarkdown(markdown)); },
};

function embedded() {
  if (owner() !== local) throw new ImAccountScopeClosedError();
  return local;
}

export const wecomGroupNotificationService = {
  ...wecomNotificationPreferences, ...wecomNotificationPublisher,
  getState: () => embedded().getState(),
  setEnabled: (...args: Parameters<typeof local.setEnabled>) => embedded().setEnabled(...args),
  clear: (...args: Parameters<typeof local.clear>) => embedded().clear(...args),
  saveAndTest: (...args: Parameters<typeof local.saveAndTest>) => track(embedded().saveAndTest(...args)),
  test: (...args: Parameters<typeof local.test>) => track(embedded().test(...args)),
};

export function initWecomGroupNotificationIpc(): void {
  const runAccountScoped = <T>(
    operation: (accountGeneration: number) => T | Promise<T>,
  ): Promise<T> => {
    const accountGeneration = captureImAccountGeneration();
    if (accountGeneration === null) {
      return Promise.reject(new ImAccountScopeClosedError());
    }
    return runInImAccountGeneration(accountGeneration, async () => operation(accountGeneration));
  };

  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'wecomGroupNotification:get-state': () => local.getState(),
    'wecomGroupNotification:save-and-test': async (webhookUrl, testMessage) => {
      if (typeof webhookUrl !== 'string') throw new TypeError('webhookUrl must be a string');
      const accountGeneration = captureImAccountGeneration();
      if (accountGeneration === null) throw new ImAccountScopeClosedError();
      return runInImAccountGeneration(accountGeneration, () =>
        local.saveAndTest(webhookUrl, parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        ),
      );
    },
    'wecomGroupNotification:test': async (testMessage) =>
      runAccountScoped(async (accountGeneration) => {
        await local.test(parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        );
        return { ok: true as const };
      }),
    'wecomGroupNotification:set-enabled': (enabled) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
      return runAccountScoped(() => local.setEnabled(enabled));
    },
    'wecomGroupNotification:clear': () =>
      runAccountScoped(() => local.clear()),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    const dispatch = (origin: Origin | undefined, args: unknown[]) => {
      if (owner() === local) {
        const result = handler(...args);
        return result instanceof Promise ? track(result) : result;
      }
      if (!origin || !delegate) throw new ImAccountScopeClosedError();
      return track(delegate.invoke(channel, args, origin));
    };
    registerCloudDomainCall(channel, (...args) => dispatch(cloudManagementExecution(), args));
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedAppRendererEvent(event);
      return dispatch(event, args);
    });
  }
}
