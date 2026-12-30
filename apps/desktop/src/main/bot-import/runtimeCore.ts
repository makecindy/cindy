import { and, eq, isNull, ne } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botSessionLinks, botProfiles, sessions } from '../localDb/schema.js';
import { closeInvalidImportedConnections } from './connections.js';
import type { createCompanionEnvironmentStore } from './environment.js';
import { projectEnvironmentDiscovery } from './environmentJson.js';
import { fingerprint } from './files.js';
import { CompanionImportError } from './types.js';

const companionKey = (root: string, botId: string) => fingerprint([root, botId]);

export interface CompanionRuntimePorts {
  environment(): Pick<ReturnType<typeof createCompanionEnvironmentStore>, 'read' | 'readDiscovery' | 'finishRemoval' | 'recoverRemovals'>;
  captureOwner(): { scope: string; root: string; assert(): void };
}

export type CompanionRuntime = ReturnType<typeof createCompanionRuntime>;

export function createCompanionRuntime(ports: CompanionRuntimePorts) {
  const deletedCompanions = new Set<string>();

  async function finishCompanionEnvironmentRemoval(root: string, botId: string, assertOwner: () => void): Promise<void> {
    assertOwner();
    deletedCompanions.add(companionKey(root, botId));
    await closeInvalidImportedConnections();
    assertOwner();
    await ports.environment().finishRemoval(root, botId, assertOwner);
  }

  async function recoverCompanionEnvironmentRemovals(): Promise<void> {
    const { root, assert } = ports.captureOwner();
    const db = getDbClient().drizzle;
    await ports.environment().recoverRemovals(root, assert, async botId => {
      const [profile] = await db.select({ id: botProfiles.id }).from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      return !!profile;
    });
  }

  async function readCompanionSessionScope(sessionId: string) {
    const { scope: owner, root: userData, assert } = ports.captureOwner();
    let botId: string | undefined;
    const assertOwner = () => {
      assert();
      if (botId && deletedCompanions.has(companionKey(userData, botId)))
        throw new CompanionImportError('COMPANION_DELETED');
    };
    const [link] = await getDbClient().drizzle.select({ botId: botSessionLinks.botId })
      .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId)).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId)).where(and(eq(botSessionLinks.sessionId, sessionId), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'), eq(sessions.status, 'active'), ne(botSessionLinks.role, 'history'))).limit(1);
    botId = link?.botId;
    assertOwner();
    if (!link) return undefined;
    return { owner, assertOwner, botId: link.botId, userData };
  }

  async function readCompanionSessionEnvironment(sessionId: string) {
    const scope = await readCompanionSessionScope(sessionId);
    if (!scope) return undefined;
    const { owner, userData, botId, assertOwner } = scope;
    const environment = await ports.environment().read(userData, botId, assertOwner);
    if (!environment) return undefined;
    return { identity: fingerprint([owner, botId, projectEnvironmentDiscovery(environment).identity]), environment, assertOwner, botId, userData };
  }

  async function readCompanionSessionDiscovery(sessionId: string) {
    const scope = await readCompanionSessionScope(sessionId);
    if (!scope) return undefined;
    const { owner, userData, botId, assertOwner } = scope;
    const environment = await ports.environment().readDiscovery(userData, botId, assertOwner);
    if (!environment) return undefined;
    return { identity: fingerprint([owner, botId, environment.identity]), environment, assertOwner, botId, userData };
  }

  async function resolveCompanionRuntimeEnvironment(sessionId: string) {
    const result = await readCompanionSessionDiscovery(sessionId);
    return result ? { identity: result.identity, assertCurrent: result.assertOwner } : undefined;
  }

  return {
    finishCompanionEnvironmentRemoval, recoverCompanionEnvironmentRemovals, readCompanionSessionScope,
    readCompanionSessionEnvironment, readCompanionSessionDiscovery, resolveCompanionRuntimeEnvironment,
  };
}
