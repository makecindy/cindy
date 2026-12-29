import os from 'node:os';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { setCompanionImportPorts } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { companionEnvironmentKey, createCompanionEnvironmentStore } from '../../../desktop/src/main/bot-import/environment.js';
import { removeCompanionMemoryReferences } from '../../../desktop/src/main/bot-import/memoryMediaRefs.js';
import { CompanionImportError } from '../../../desktop/src/main/bot-import/types.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { writeImportedBotInvitation } from '../../../desktop/src/main/localDb/ipc/botImportedInvitationCore.js';
import { reconcileBotProfileFolderCore } from '../../../desktop/src/main/localDb/ipc/botProfileFromFolderCore.js';
import { parseJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { createBotCanonicalSessionCore } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.js';
import { botProfiles, botProfileVersions } from '../../../desktop/src/main/localDb/schema.js';
import { ensureBotWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { createRoutineAutomations, type RoutineAutomationPorts } from '../../../desktop/src/main/maker-ipc/botRoutineAutomationsCore.js';
import { createCompanionSecretIo } from '../../../desktop/src/main/secrets/companionSecretCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { SUPPORTED_LOCALES } from '../../../desktop/src/shared/locale.js';
import { captureInvitationAdmission, enqueueCompanionInvitation, type CompanionProfileIpcPorts } from '../ipc-bindings/companion-profile.js';
import { createHostCompanionImportPorts, type HostCompanionImportSources } from './companion-import.js';
import { createHostCompanionMemory, createHostCompanionProfileWriter } from './companion-local.js';

export interface HostCompanionPackagePorts extends HostCompanionImportSources {
  packageRoot(): string;
  memory: Parameters<typeof createHostCompanionMemory>[1];
  automationLoader(): Awaited<ReturnType<RoutineAutomationPorts['loader']>>;
  automationScheduler(): Awaited<ReturnType<RoutineAutomationPorts['scheduler']>>;
  credentials(authorize: () => void): { encrypt(value: string): string } | null;
  readCredentials(authorize: () => void): { decrypt(value: string): string } | null;
  isHandedOver(): boolean;
  resumeImports(): Promise<void>;
}

export function installHostCompanionPackages(profileDir: string, profile: CompanionProfileIpcPorts, ports: HostCompanionPackagePorts): void {
  const captureOwner = () => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new CompanionImportError('OWNER_CHANGED');
    const assertCurrent = captureInvitationAdmission(profile, profile.readOwnerStamp(), snapshot);
    assertCurrent();
    return { client: snapshot.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
  };
  const joined = (assertCaller: () => void) => {
    const owner = captureOwner();
    const assertCurrent = () => { owner.assertCurrent(); assertCaller(); };
    assertCurrent();
    return { ...owner, assertCurrent };
  };
  const available = <T>(credentials: T | null): T => {
    if (!credentials) throw new CompanionImportError('CREDENTIAL_STORAGE_UNAVAILABLE');
    return credentials;
  };
  const secrets = createCompanionSecretIo({
    dir: () => path.join(profileDir, 'safe-storage'),
    isAvailable: () => ports.readCredentials(() => {}) !== null,
    cipher: {
      encrypt: value => Buffer.from(available(ports.credentials(() => {})).encrypt(value), 'base64'),
      decrypt: value => available(ports.readCredentials(() => {})).decrypt(value.toString('base64')),
    },
  });
  const store = createCompanionEnvironmentStore({
    ...secrets,
    write(key, value, assertOwner) {
      const { assertCurrent } = joined(assertOwner ?? (() => {}));
      return secrets.write(key, value, assertCurrent);
    },
    async removeResources(botId, assertOwner) {
      await removeCompanionMemoryReferences(botId, captureOwner().client.drizzle, assertOwner);
      await secrets.removeResourceFiles(companionEnvironmentKey(botId), assertOwner);
    },
  });
  const environment: typeof store = {
    ...store,
    readDiscovery: async (...args) => ports.isHandedOver() ? store.readDiscovery(...args) : undefined,
  };
  const memory = createHostCompanionMemory(captureOwner, () => ports.memory());
  const routines = createRoutineAutomations({
    loader: async () => ports.automationLoader(), scheduler: async () => ports.automationScheduler(),
  });
  const { t } = createMainI18n(() => []);

  const readBot = async (botId: string) => {
    const snapshot = getCurrentDbClientSnapshot();
    const scope = activeOwnerScopeKey();
    if (!snapshot) throw new CompanionImportError('OWNER_CHANGED');
    const [row] = await snapshot.client.drizzle.select({
      status: botProfiles.status, canonicalSessionId: botProfiles.canonicalSessionId, currentVersion: botProfiles.currentVersion,
    }).from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    if (getCurrentDbClientSnapshot() !== snapshot || activeOwnerScopeKey() !== scope) throw new CompanionImportError('OWNER_CHANGED');
    if (!row) throwIpcError('NOT_FOUND', 'Bot does not exist');
    return { ...row, canonicalSessionId: row.canonicalSessionId ?? undefined };
  };

  setCompanionImportPorts({
    home: () => os.homedir(),
    packageRoot: () => ports.packageRoot(),
    legacyUserDataDir: () => profileDir,
    t: key => t(key),
    captureWrite: () => captureOwner().assertCurrent,
    environment,
    async recoverEnvironmentRemovals() {
      const owner = captureOwner();
      await environment.recoverRemovals(owner.userDataDir, owner.assertCurrent, async botId => {
        const [row] = await owner.client.drizzle.select({ id: botProfiles.id }).from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
        return !!row;
      });
    },
    ...createHostCompanionImportPorts(ports, { captureOwner, environment, readBot }),
    companions: {
      async list() {
        const { client, assertCurrent } = captureOwner();
        const rows = await client.drizzle.select({ name: botProfiles.displayName, status: botProfiles.status })
          .from(botProfiles).where(isNull(botProfiles.hiddenAt));
        assertCurrent();
        return rows;
      },
      read: readBot,
      create(input, assertCaller) {
        const owner = joined(assertCaller);
        return createHostCompanionProfileWriter({
          ...profile, profileDir, captureOwner: () => owner,
          async validateTaskModel(route) {
            const resolved = await profile.resolveTaskModel(route);
            owner.assertCurrent();
            return !!resolved;
          },
        }).createBotProfile(input);
      },
      createConversation(input) {
        const captured = captureOwner();
        const owner = { ...captured, assertWritable: captured.assertCurrent };
        return createBotCanonicalSessionCore({
          captureOwner: () => owner,
          readPrimaryRoute: async config => (await profile.readEffectiveBotModelChain(config))[0] ?? null,
          reconcileProfileFolder: () => reconcileBotProfileFolderCore(input.botId, owner, profileDir, profile.log.warn),
          closeSession: profile.closeSession, onChanged: profile.onChanged, warn: profile.log.warn,
        })(input);
      },
      reconcile(botId, assertCaller) {
        const owner = joined(assertCaller);
        return reconcileBotProfileFolderCore(botId, { ...owner, assertWritable: owner.assertCurrent }, profileDir, profile.log.warn);
      },
      importDocument: (...args) => memory.importDocument(...args),
      async prepareInvitation(botId, requestId, locale, opening) {
        const owner = captureOwner();
        const written = await writeImportedBotInvitation(owner, {
          botId, requestId, opening, locale: SUPPORTED_LOCALES.find(value => value === locale) ?? 'zh-CN',
        });
        if (!written) return;
        profile.onChanged(botId);
        enqueueCompanionInvitation(profileDir, profile, botId, owner, owner.assertCurrent);
      },
    },
    routines: {
      find: routines.findRoutineAutomations,
      write: routines.writeRoutineAutomations,
      setRunning: routines.setRoutineAutomationsRunning,
      async prepare(botId, ownerRoot, assertCaller) {
        const owner = joined(assertCaller);
        const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, profileDir);
        const [row] = await owner.client.drizzle.select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
          .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
            eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)).limit(1);
        owner.assertCurrent();
        if (!row) throwIpcError('NOT_FOUND', 'Bot does not exist');
        const [route] = await profile.readEffectiveBotModelChain(parseJson(row.capabilitiesJson)).catch(() => []);
        owner.assertCurrent();
        return { workingDir, route: route ?? null };
      },
    },
  });
}
