import { OFFICIAL_COMPANION_PROVIDERS, type OfficialCompanionProvider, type SlackHookStore } from '../../../../desktop/src/main/hook-control/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { SlackHookView } from '../../../../desktop/src/shared/hookControlIpc.js';
import type { ImWriterAdmission } from '../../official-settings-file.js';

type Check = () => void;
type Compensate = (check: Check) => Promise<void>;

export interface CompanionAssignmentSettings {
  store: Pick<SlackHookStore, 'get' | 'setCompanionBotId' | 'withWriteAdmission'>;
  manager: { snapshot(): SlackHookView };
  assertCurrent(): void;
}

export interface CompanionAssignmentSource {
  admission(): ImWriterAdmission | null;
  settings(): CompanionAssignmentSettings | null;
  broadcast(view: SlackHookView): void;
}

const changed = (): never => throwIpcError('PRECONDITION_FAILED', 'Official IM settings changed');

export function captureCompanionOfficialAssignments(source: CompanionAssignmentSource, log: { warn(message: string, detail?: Record<string, unknown>): void }) {
  const lease = source.admission();
  if (!lease) throwIpcError('UNSUPPORTED_CAPABILITY', 'Official IM settings are still managed by Desktop');
  lease.assertCurrent();
  const settings = source.settings();
  if (!settings) throwIpcError('PRECONDITION_FAILED', 'Official IM settings are not ready');
  settings.assertCurrent();
  const { store, manager } = settings;
  const admitWrite = store.withWriteAdmission?.bind(store);
  if (!admitWrite) throwIpcError('PRECONDITION_FAILED', 'Official IM settings cannot be written safely');
  const assertCurrent = () => {
    if (source.admission() !== lease) changed();
    lease.assertCurrent();
    const current = source.settings();
    if (current?.store !== store || current.manager !== manager) changed();
    settings.assertCurrent();
  };
  const write = <T>(check: Check, action: () => T): T => {
    const admit = () => { check(); assertCurrent(); };
    admit();
    return admitWrite(admit, action);
  };
  const swap = (check: Check, provider: OfficialCompanionProvider, from: string | null, to: string | null) => write(check, () => {
    if ((store.get().companionBotIds?.[provider] ?? null) !== from) return false;
    store.setCompanionBotId(provider, to);
    return true;
  });
  const announce = (check: Check) => {
    try {
      source.broadcast(write(check, () => manager.snapshot()));
    } catch (error) {
      log.warn('Companion assignment change was not announced', { error: String(error) });
    }
  };
  return {
    assertCurrent,
    async detach(botId: string, check: Check, undoCheck: Check): Promise<Compensate> {
      const cleared: OfficialCompanionProvider[] = [];
      const undo: Compensate = async admit => {
        const pending = cleared.splice(0).reverse();
        let failure: unknown;
        for (const [index, provider] of pending.entries()) {
          try {
            swap(admit, provider, null, botId);
          } catch (error) {
            failure ??= error;
            cleared.unshift(...pending.slice(index).reverse());
            break;
          }
        }
        if (pending.length > cleared.length) announce(admit);
        if (failure) throw failure;
      };
      try {
        for (const provider of OFFICIAL_COMPANION_PROVIDERS) if (swap(check, provider, botId, null)) cleared.push(provider);
      } catch (error) {
        await undo(undoCheck).catch(cause =>
          log.warn('Companion assignment rollback pending', { botId, providers: [...cleared], error: String(cause) }));
        throw error;
      }
      if (cleared.length) announce(check);
      return undo;
    },
  };
}
