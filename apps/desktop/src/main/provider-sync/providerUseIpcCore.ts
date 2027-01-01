import {
  isProviderUseSetCellInput,
  type ProviderUseSetCellInput,
  type ProviderUseSetCellResult,
  type ProviderUseView,
} from '../../shared/providerUseView.js';
import { parseProviderKeySyncAction, type ProviderKeySyncAction } from '../../shared/providerKeySyncView.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const PROVIDER_USE_VIEW_CHANGE_DELAY_MS = 150;

export interface ProviderUseService {
  view(): ProviderUseView;
  setCell(input: ProviderUseSetCellInput, assertCurrent?: () => void): Promise<ProviderUseSetCellResult>;
  setEnabled(enabled: boolean, assertCurrent?: () => void): Promise<ProviderUseView>;
  keysAct(action: ProviderKeySyncAction, assertCurrent?: () => void): Promise<ProviderUseView>;
}

export function serveProviderUseSetCell(
  service: ProviderUseService,
  input: unknown,
  assertCurrent?: () => void,
): Promise<ProviderUseSetCellResult> {
  if (!isProviderUseSetCellInput(input)) throwIpcError('INVALID_PARAMS', 'invalid provider use change');
  return service.setCell(input, assertCurrent);
}

export async function serveProviderUseSetEnabled(
  service: ProviderUseService,
  input: unknown,
  assertCurrent?: () => void,
): Promise<ProviderUseView> {
  const enabled = (input as { enabled?: unknown } | null)?.enabled;
  if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required');
  try {
    return await service.setEnabled(enabled, assertCurrent);
  } catch {
    assertCurrent?.();
    throwIpcError('INTERNAL', 'provider sync switch could not be saved');
  }
}

export async function serveProviderUseKeysAct(
  service: ProviderUseService,
  input: unknown,
  assertCurrent?: () => void,
): Promise<ProviderUseView> {
  const action = parseProviderKeySyncAction(input) ?? throwIpcError('INVALID_PARAMS', 'invalid provider key change');
  try {
    return await service.keysAct(action, assertCurrent);
  } catch {
    assertCurrent?.();
    throwIpcError('INTERNAL', 'provider key change could not be saved');
  }
}

export interface ProviderUseViewChanges {
  changed(): void;
  stop(): void;
}

export function createProviderUseViewChanges(notify: () => void): ProviderUseViewChanges {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    changed() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        notify();
      }, PROVIDER_USE_VIEW_CHANGE_DELAY_MS);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
