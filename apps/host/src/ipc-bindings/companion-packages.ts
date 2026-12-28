import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  inviteNativeBotPackage, listNativeBotPackages, readNativeBotPackageResult, recoverNativeBotPackages,
} from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { throwCompanionImportIpcError } from '../../../desktop/src/main/bot-import/importIpcErrorCore.js';
import type { BotPackageIdentity } from '../../../desktop/src/shared/botMarket.js';
import { installHostCompanionPackages, type HostCompanionPackagePorts } from '../agent/companion-packages.js';
import { acquireOwner, recoverHostCompanionInvitations, type CompanionProfileIpcPorts } from './companion-profile.js';
import type { HostIpcBinding } from './index.js';

export function companionPackagesIpcBindings(profileDir: string, profile: CompanionProfileIpcPorts,
  ports: HostCompanionPackagePorts): Record<string, HostIpcBinding> {
  installHostCompanionPackages(profileDir, profile, ports);
  const reply = async <T>(ctx: HostIpcHandlerContext, run: () => Promise<T>): Promise<T> => {
    const owner = acquireOwner(profile, ctx);
    try { return await run(); }
    catch (error) {
      owner.assertCurrent();
      return throwCompanionImportIpcError(error);
    }
  };
  return {
    'companion-packages:list': (_args, ctx) => reply(ctx, listNativeBotPackages),
    'companion-packages:invite': ([input], ctx) => reply(ctx, () =>
      inviteNativeBotPackage(input as BotPackageIdentity & { locale?: string }, 'host')),
    'companion-packages:status': async ([requestId], ctx) =>
      await reply(ctx, () => readNativeBotPackageResult(requestId as string)) ?? null,
  };
}

export async function resumeHostCompanions(profileDir: string, profile: CompanionProfileIpcPorts): Promise<void> {
  const results = await Promise.allSettled([recoverNativeBotPackages(), recoverHostCompanionInvitations(profileDir, profile)]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
