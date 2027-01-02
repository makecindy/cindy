import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { CompanionImportSelection } from '@cindy/maker-shared/companion-import';
import {
  getGrokBotImportGuide, importGrokBotExportFile, importGrokBotExportText, inviteNativeBotPackage, isCompanionImportActive, listCompanionImportSources,
  listNativeBotPackages, previewCompanionImport, readCompanionImportResult, recoverCompanionImports, startCompanionImport,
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
  const controller = (ctx: HostIpcHandlerContext) => `window:${ctx.callerDocument ?? ''}`;
  let resuming: Promise<void> | undefined;
  const status: HostIpcBinding = async ([requestId], ctx) => {
    const result = await reply(ctx, () => readCompanionImportResult(requestId as string));
    if (result?.status === 'running' && !isCompanionImportActive(result.requestId))
      resuming ??= ports.resumeImports().finally(() => { resuming = undefined; });
    return result ?? null;
  };
  return {
    'companion-import:grok-bot-guide': (_args, ctx) => reply(ctx, getGrokBotImportGuide),
    'companion-import:import-grok-bot-text': ([text], ctx) => reply(ctx, () => importGrokBotExportText(text as string, controller(ctx))),
    'companion-import:pick-grok-bot-file': ([input], ctx) => reply(ctx, () =>
      importGrokBotExportFile((input as { filePath: string }).filePath, controller(ctx))),
    'companion-import:preview': ([sourceId], ctx) => reply(ctx, () => previewCompanionImport(sourceId as string, controller(ctx))),
    'companion-import:sources': (_args, ctx) => reply(ctx, () => listCompanionImportSources(controller(ctx))),
    'companion-import:start': ([input], ctx) => reply(ctx, () => startCompanionImport(input as CompanionImportSelection, controller(ctx))),
    'companion-import:status': status,
    'companion-packages:list': (_args, ctx) => reply(ctx, listNativeBotPackages),
    'companion-packages:invite': ([input], ctx) => reply(ctx, () =>
      inviteNativeBotPackage(input as BotPackageIdentity & { locale?: string }, 'host')),
    'companion-packages:status': status,
  };
}

export async function resumeHostCompanions(profileDir: string, profile: CompanionProfileIpcPorts): Promise<void> {
  const results = await Promise.allSettled([recoverCompanionImports(), recoverHostCompanionInvitations(profileDir, profile)]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
