import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { currentCodexCredentialGeneration } from '../../../../desktop/src/main/maker-host/codexCredentialRead.js';
import { mapCodexAppServerModelsToCatalog } from '../../../../desktop/src/main/maker-host/codexModelMapping.js';
import { getCustomProvider, updateCustomProviderIfUnchanged } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import { readCreatedSubscriptionProvidersIfReadable, resolveSubscriptionPoolProvider } from '../../../../desktop/src/main/subscription-accounts/placement.js';
import { readOpenAiLegacyAccountsIfReadable } from '../../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostProviderConfig } from '../provider-config.js';

export async function prepareStandaloneCodexRediscovery(
  config: Pick<ReturnType<typeof createHostProviderConfig>, 'codexAccounts' | 'list'>,
  id: string,
  admit: () => void,
) {
  const account = () => {
    admit();
    if (id === 'openai' || !config.codexAccounts.isCodexAccountProvider(id)
      || readOpenAiLegacyAccountsIfReadable() === null || readCreatedSubscriptionProvidersIfReadable() === null
      || resolveSubscriptionPoolProvider(id)) {
      throwIpcError('PRECONDITION_FAILED', 'Standalone Codex account unavailable');
    }
    if (!config.codexAccounts.codexAccountState(id).authenticated) return null;
    return currentCodexCredentialGeneration(path.join(config.codexAccounts.codexAccountHome(id), 'account.json'));
  };
  const original = account();
  if (!original) return { kind: 'unauthorized' as const, at: new Date().toISOString() };
  const assertCurrent = () => {
    if (!isDeepStrictEqual(original, account())) {
      throwIpcError('PRECONDITION_FAILED', 'Codex account changed during model discovery');
    }
  };
  const previous = await getCustomProvider(id);
  assertCurrent();
  const runtime = previous?.runtimes.codex;
  if (!runtime || previous?.auth?.native !== 'codex') {
    throwIpcError('PRECONDITION_FAILED', 'Standalone Codex provider unavailable');
  }
  return {
    assertCurrent,
    async onModelsListed(items: Parameters<typeof mapCodexAppServerModelsToCatalog>[0]) {
      assertCurrent();
      const models = mapCodexAppServerModelsToCatalog(items).map(model => ({
        id: model.id,
        name: model.name,
        supportsUltrafastMode: model.supportsUltrafastMode === true,
        ...(model.contextWindowVerified ? { contextWindow: model.contextWindow } : {}),
        discoveredMetadata: model.discoveredMetadata,
      }));
      const next = { ...previous, runtimes: { ...previous.runtimes, codex: { ...runtime, models } } };
      if (!await updateCustomProviderIfUnchanged(id, previous, next, undefined, { assertWritable: assertCurrent })) {
        throwIpcError('PRECONDITION_FAILED', 'Codex configuration changed during model discovery');
      }
      assertCurrent();
      await config.list({ migrate: false, assertWritable: assertCurrent });
    },
  };
}
