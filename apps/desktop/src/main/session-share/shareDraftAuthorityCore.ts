import { isDeepStrictEqual } from 'node:util';
import type { AccountOperationScope } from '../localDb/ipc/accountRecordActionsCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ShareDraftAuthorityPorts<Options, Preview, Receipt> {
  prepareUnlock(id: string, password: string, check: () => void): Promise<() => Preview>;
  cancel(id: string): void;
  commit(id: string, options: Options, beforeEffect: () => void): Promise<Receipt>;
  observeCommitted(id: string, options: Options, check: () => void): Promise<Receipt | null>;
}

type Settlement<Options, Receipt> =
  | { phase: 'dispatching' | 'unknown'; options: Options }
  | { phase: 'committed'; options: Options; receipt: Receipt };

export function createShareDraftAuthority<Options, Preview, Receipt>(
  ports: ShareDraftAuthorityPorts<Options, Preview, Receipt>, now: () => number = Date.now,
) {
  type Entry = {
    issuer: AccountOperationScope;
    expires: number;
    unlocking: boolean;
    settlement?: Settlement<Options, Receipt>;
  };
  const entries = new Map<string, Entry>();
  const ttl = 10 * 60_000;

  function bindInspected(id: string, issuer: AccountOperationScope) {
    issuer.read();
    if (issuer.origin !== 'document' || !id) throwIpcError('PERMISSION_DENIED', 'Invalid draft issuer');
    for (const [key, entry] of entries) {
      if (entry.expires <= now() && !entry.unlocking && entry.settlement?.phase !== 'dispatching') entries.delete(key);
    }
    if (entries.has(id) || entries.size >= 512) throwIpcError('PRECONDITION_FAILED', 'Draft registry unavailable');
    entries.set(id, { issuer, expires: now() + ttl, unlocking: false });
  }

  function lookup(id: string, scope: AccountOperationScope) {
    scope.read();
    const entry = entries.get(id);
    if (!entry || entry.expires <= now() || scope.origin !== 'document' || entry.issuer.document !== scope.document)
      throwIpcError('NOT_FOUND', 'Share draft unavailable');
    entry.issuer.read();
    return entry;
  }

  return {
    bindInspected,
    async unlock(scope: AccountOperationScope, id: string, password: string) {
      const entry = lookup(id, scope);
      if (entry.unlocking || entry.settlement) throwIpcError('PRECONDITION_FAILED', 'Share draft busy');
      const check = () => {
        if (lookup(id, scope) !== entry) throwIpcError('NOT_FOUND', 'Draft retired');
        scope.write();
      };
      check();
      entry.unlocking = true;
      try {
        const apply = await ports.prepareUnlock(id, password, check);
        check();
        const preview = apply();
        entry.expires = now() + ttl;
        return preview;
      } finally {
        entry.unlocking = false;
      }
    },
    cancel(scope: AccountOperationScope, id: string) {
      scope.read();
      if (scope.origin !== 'document') throwIpcError('PERMISSION_DENIED', 'Invalid draft caller');
      if (!entries.has(id)) return { ok: true };
      const entry = lookup(id, scope);
      if (entry.settlement) throwIpcError('PRECONDITION_FAILED', 'Import already submitted');
      scope.write();
      ports.cancel(id);
      entries.delete(id);
      return { ok: true };
    },
    async commit(scope: AccountOperationScope, id: string, options: Options): Promise<Receipt> {
      const entry = lookup(id, scope);
      if (entry.unlocking) throwIpcError('PRECONDITION_FAILED', 'Share draft busy');
      const prior = entry.settlement;
      if (prior) {
        if (!isDeepStrictEqual(prior.options, options)) throwIpcError('PRECONDITION_FAILED', 'Import intent changed');
        if (prior.phase === 'committed') return structuredClone(prior.receipt);
        if (prior.phase === 'dispatching') throwIpcError('PRECONDITION_FAILED', 'Import in progress');
        const check = () => { lookup(id, scope); };
        const receipt = await ports.observeCommitted(id, prior.options, check);
        check();
        if (receipt === null) throwIpcError('PRECONDITION_FAILED', 'Import outcome unknown');
        entry.settlement = { phase: 'committed', options: prior.options, receipt: structuredClone(receipt) };
        return receipt;
      }
      scope.write();
      const intent = structuredClone(options);
      const dispatch = { phase: 'dispatching' as const, options: intent };
      entry.settlement = dispatch;
      let submitted = false;
      const beforeEffect = () => {
        lookup(id, scope);
        if (entry.settlement !== dispatch) throwIpcError('PRECONDITION_FAILED', 'Import already settled');
        scope.write();
        submitted = true;
      };
      try {
        const receipt = await ports.commit(id, structuredClone(intent), beforeEffect);
        if (!submitted) {
          entry.settlement = { phase: 'unknown', options: intent };
          throwIpcError('PRECONDITION_FAILED', 'Import writer did not confirm admission');
        }
        entry.settlement = { phase: 'committed', options: intent, receipt: structuredClone(receipt) };
        lookup(id, scope);
        return receipt;
      } catch (error) {
        if (entry.settlement.phase === 'dispatching') {
          if (submitted) entry.settlement = { phase: 'unknown', options: intent };
          else delete entry.settlement;
        }
        scope.read();
        throw error;
      }
    },
  };
}
