import { eq } from 'drizzle-orm';
import type { AutoReviewDelegate, InteractionDecision, InteractionRequest, Maker, Session } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { takeOverImportedBot } from '../../../desktop/src/main/bot-import/botTakeover.js';
import type { CompanionImportPorts } from '../../../desktop/src/main/bot-import/companionImportPorts.js';
import { connectImportedImBot, importedImBotTarget, type ImportedImBotPorts } from '../../../desktop/src/main/bot-import/imBotConnectionsCore.js';
import { CompanionImportError } from '../../../desktop/src/main/bot-import/types.js';
import { importMemoryMedia } from '../../../desktop/src/main/bot-import/memoryMediaCore.js';
import { readOpenClawCronDatabase } from '../../../desktop/src/main/bot-import/openclawCron.js';
import { createImportProbeAuthorization } from '../../../desktop/src/main/bot-import/probeAuthorizationCore.js';
import { verifyImportedAutomation } from '../../../desktop/src/main/bot-import/verificationCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

type RequestHost = (sessionId: string, request: InteractionRequest, signal: AbortSignal,
  options: { session?: Session; isCurrent(): boolean }) => Promise<InteractionDecision>;

export interface HostCompanionImportSources {
  maker(): Maker | null;
  review(): AutoReviewDelegate | null;
  requestHost(): RequestHost | null;
  importedImBot(assertWrite: () => void): ImportedImBotPorts;
  insertMessage(sessionId: string, message: { clientId: string; role: 'assistant'; content: string },
    options: { assertCommit(): void }): Promise<unknown>;
}

export function createHostCompanionImportPorts(sources: HostCompanionImportSources, base: Pick<CompanionImportPorts, 'environment'> & {
  captureOwner(): { client: DbClient; assertCurrent(): void };
  readBot: CompanionImportPorts['companions']['read'];
}): Pick<CompanionImportPorts, 'readCronDatabase' | 'createMessage' | 'importMedia' | 'verifyAutomation' | 'im'> {
  const probe = createImportProbeAuthorization({
    maker: () => sources.maker(),
    async readStatus(sessionId) {
      const { client } = base.captureOwner();
      const [row] = await client.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      return row?.status;
    },
    review: (...args) => sources.review()?.(...args) ?? Promise.resolve({ verdict: 'ask', unavailable: true }),
    confirm() {
      const request = sources.requestHost();
      if (!request) return undefined;
      const scope = activeOwnerScopeKey();
      const isCurrent = () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending();
      return (sessionId, permission, signal) => {
        const session = sources.maker()?.getSession(sessionId);
        const ask = () => request(sessionId, permission, signal, { session, isCurrent });
        return session ? session.runHostInteraction(permission, ask) : ask();
      };
    },
  });
  const viaChat = <T>(run: (assertCurrent: () => void) => T): T => {
    const { assertCurrent } = base.captureOwner();
    try { return run(assertCurrent); }
    catch { assertCurrent(); throw new CompanionImportError('IMPORT_IM_UNAVAILABLE'); }
  };
  const bots = () => viaChat(assertCurrent => {
    const bot = sources.importedImBot(assertCurrent);
    const find: ImportedImBotPorts['find'] = (...args) => viaChat(() => bot.find(...args));
    const whileOpen = async <T>({ channel }: Parameters<ImportedImBotPorts['add']>[0], run: () => Promise<T>) => {
      try { return await run(); } catch (error) { find(channel, ''); throw error; }
    };
    return {
      find,
      assertAddable: input => whileOpen(input, () => bot.assertAddable(input)),
      add: (input, options) => whileOpen(input, () => bot.add(input, options)),
    } satisfies ImportedImBotPorts;
  });
  return {
    readCronDatabase: input => readOpenClawCronDatabase(input, hostRuntimeLayout().openclawCronWorker),
    createMessage: (sessionId, message) => sources.insertMessage(sessionId, message, { assertCommit: base.captureOwner().assertCurrent }),
    importMedia(botId, sessionId, bytes, assertOwner) {
      const { client, assertCurrent } = base.captureOwner();
      return importMemoryMedia({
        db: () => client.drizzle, captureScope: hostMediaJournal.captureMediaRefCompensationScope, ingest: hostMediaIngest.ingestMedia,
      }, botId, sessionId, bytes, () => { assertCurrent(); assertOwner(); });
    },
    verifyAutomation: (...args) => verifyImportedAutomation({
      environment: () => base.environment, maker: () => sources.maker(), readBot: base.readBot, probe,
    }, ...args),
    im: {
      async connect(botId, credential) {
        if (credential.format !== 'telegram' && credential.format !== 'discord') return undefined;
        return connectImportedImBot(bots(), botId, credential);
      },
      target: async (botId, credential) => importedImBotTarget(bots(), botId, credential),
      takeOver: takeOverImportedBot,
    },
  };
}
