import type { BrowserWindow } from 'electron';
import type { HostIpcEntry, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';

type MigrationSkillDocument = { id: string; signal: AbortSignal };
type SkillChannel = 'skillhub:install' | 'skillhub:set-enabled';
type InstallReply = { success?: unknown; errorCode?: unknown; error?: unknown; absolutePath?: unknown };
type EnableReply = { cindyEnabled?: unknown; enabled?: unknown };

export function createHostSetupSkillPorts(input: {
  findEntry(channel: SkillChannel): HostIpcEntry | undefined;
  readWindow(): BrowserWindow | null | undefined;
  isTrustedWindow(window: BrowserWindow): boolean;
  readDocument(window: BrowserWindow): MigrationSkillDocument | null | undefined;
  readOwner(): HostIpcOwnerStamp;
  boundaryPending(): boolean;
  ownerBoundaryPending(): boolean;
  matchesOwner(expected: HostIpcOwnerStamp, actual: HostIpcOwnerStamp): boolean;
  invoke(entry: HostIpcEntry, args: readonly unknown[], document: MigrationSkillDocument): Promise<unknown>;
}) {
  const call = async (channel: SkillChannel, payload: Record<string, unknown>) => {
    const entry = input.findEntry(channel);
    if (!entry) throw createIpcError('UNSUPPORTED_CAPABILITY', `Unknown Host IPC channel: ${channel}`);
    const window = input.readWindow();
    if (!window || !input.isTrustedWindow(window)) {
      throw createIpcError('PRECONDITION_FAILED', 'Migration skill change requires an active window');
    }
    const document = input.readDocument(window);
    if (!document) throw createIpcError('PRECONDITION_FAILED', 'Migration skill change requires an active document');
    const owner = { ...input.readOwner() };
    const migrationDocument = { ...document, id: document.id + '-setup' };
    const check = () => {
      if (document.signal.aborted || !input.isTrustedWindow(window)) {
        throw createIpcError('PRECONDITION_FAILED', 'Migration skill change window is no longer available');
      }
      if (!owner.dataOwnerId || input.boundaryPending() || input.ownerBoundaryPending() ||
        !input.matchesOwner(owner, input.readOwner())) {
        throw createIpcError('OWNER_CHANGED', 'Migration skill change account changed');
      }
    };
    check();
    const result = await input.invoke(entry, [payload], migrationDocument);
    check();
    return result;
  };
  return {
    installHostSkill: async (name: string, catalogScope: 'market' | 'team' | null) => {
      const response = await call('skillhub:install', {
        name, ...(catalogScope ? { catalogScope } : {}),
      }) as InstallReply | null | undefined;
      if (!response || response.success !== true) {
        const remoteCode = typeof response?.errorCode === 'string' && response.errorCode ? response.errorCode : null;
        const code = `SKILL_${remoteCode ?? 'INSTALL_FAILED'}`;
        const message = typeof response?.error === 'string' && response.error ? response.error : code;
        throw Object.assign(new Error(message), { code });
      }
      if (typeof response.absolutePath !== 'string' || response.absolutePath.length === 0) {
        throw Object.assign(new Error('Host skill installation returned no path'), { code: 'SKILL_INSTALL_FAILED' });
      }
      return { absolutePath: response.absolutePath };
    },
    setHostSkillEnabled: async (absolutePath: string, enabled: boolean) => {
      const response = await call('skillhub:set-enabled', { absolutePath, enabled }) as EnableReply | null | undefined;
      if (!response || typeof response !== 'object' || (response.cindyEnabled !== enabled && response.enabled !== enabled)) {
        throw Object.assign(new Error('Host skill activation was not confirmed'), { code: 'SKILL_ENABLE_FAILED' });
      }
    },
  };
}
