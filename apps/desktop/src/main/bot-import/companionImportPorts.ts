import type { Routine, Schedule } from '@cindy/maker-scheduler';
import type { BotPackageOpening } from '../../shared/botMarket.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { createBotMemoryService } from '../maker-ipc/botMemoryService.js';
import type { takeOverImportedBot } from './botTakeover.js';
import type { createCompanionEnvironmentStore } from './environment.js';
import type { ImportedImBotTarget } from './imBotConnections.js';
import type { SourceReaderDeps } from './sources.js';
import type { ImportItem } from './types.js';

export interface CompanionImportRoutines {
  prepare(botId: string, ownerRoot: string, assertCurrent: () => void): Promise<{ workingDir: string; route: BotModelRoute | null }>;
  find(workingDir: string, routineId: string): Promise<Schedule[]>;
  write(workingDir: string, routine: Routine, options: { route: BotModelRoute | null; paused?: boolean }): Promise<unknown>;
  setRunning(workingDir: string, routineId: string, running: boolean): Promise<Schedule[]>;
}

export interface CompanionImportPorts {
  home(): string;
  packageRoot(): string;
  legacyUserDataDir(): string;
  t(key: string): string;
  captureWrite(): () => void;
  readonly environment: ReturnType<typeof createCompanionEnvironmentStore>;
  recoverEnvironmentRemovals(): Promise<void>;
  readCronDatabase: SourceReaderDeps['readCronDatabase'];
  createMessage(sessionId: string, message: { clientId: string; role: 'assistant'; content: string }): Promise<unknown>;
  companions: {
    list(): Promise<Array<{ name: string; status: string }>>;
    read(botId: string): Promise<{ status: string; canonicalSessionId?: string; currentVersion: number }>;
    create(input: { id: string; name: string; description: string; avatarImageBase64?: string; prepareInvitation: false },
      assertCurrent: () => void): Promise<unknown>;
    createConversation(input: { botId: string; expectedCanonicalSessionId: null; expectedProfileVersion: number }): Promise<{ canonicalSessionId: string }>;
    reconcile(botId: string, assertCurrent: () => void): Promise<unknown>;
    importDocument: ReturnType<typeof createBotMemoryService>['importDocument'];
    prepareInvitation(botId: string, requestId: string, locale?: string, opening?: BotPackageOpening): Promise<void>;
  };
  routines: CompanionImportRoutines;
  importMedia(botId: string, sessionId: string, bytes: Buffer, assertOwner: () => void): Promise<string>;
  verifyAutomation(ownerRoot: string, botId: string, item: ImportItem, assertOwner: () => void, selected: ImportItem[],
    sourceRoot: string): Promise<{ verified: boolean; reason?: string }>;
  im: {
    connect(botId: string, credential: { format: string; value: unknown }): Promise<string | undefined>;
    target(botId: string, credential: { format: string; value: unknown }): Promise<ImportedImBotTarget | string>;
    takeOver: typeof takeOverImportedBot;
  };
}
