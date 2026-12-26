import { z } from 'zod';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import type { HostAssemblyContext } from '../../assembly/context.js';
import { withMountedPluginLifecycle } from '../../assembly/plugins-mount.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

export const WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS = [
  'ghosts:install',
  'ghosts:update',
] as const;

export type Wave4PluginLocalPackageChannel = (typeof WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS)[number];

type MountContext = Pick<
  HostAssemblyContext,
  'currentAdmission' | 'profileDir' | 'localDbAdmission' | 'pluginLifecycleEnvironment'
>;

type InstallConfirmations = Pick<ReturnType<typeof createHostConfirmations>, 'installDocument'>;

export interface Wave4PluginLocalPackagesPorts {
  confirmations(): InstallConfirmations | null;
  captureDocument(caller: HostIpcHandlerContext): RequestDocumentScope | null;
}

const filePathSchema = z.string().trim().min(1).max(8192);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const tokenSchema = z.string().min(1).max(256);

const installOptionsSchema = z.object({
  expectedPackageSha256: sha256Schema,
  enable: z.boolean().optional(),
}).strict();

const updateOptionsSchema = z.object({
  expectedPackageSha256: sha256Schema,
  expectedInstalledApproval: tokenSchema,
  expectedInstalledInstanceId: tokenSchema,
  alwaysConfirm: z.boolean().optional(),
}).strict();

function unavailable(message = 'Original plugin package operation unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createWave4PluginLocalPackages(ports: Wave4PluginLocalPackagesPorts) {
  async function invoke(
    ctx: MountContext,
    caller: HostIpcHandlerContext,
    channel: Wave4PluginLocalPackageChannel,
    args: readonly unknown[],
  ): Promise<{ ghost: InstalledGhost }> {
    if (
      caller.caller !== 'local'
      || !caller.callerDocument
      || !caller.registerReplyCheck
      || !caller.assertCallerAuthorized
      || getDeviceLinkInvokeContext()
    ) {
      throwIpcError('PERMISSION_DENIED', 'Original local window required');
    }

    const filePath = filePathSchema.safeParse(args[0]);
    if (!filePath.success) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }

    const parsedOptions = channel === 'ghosts:install'
      ? installOptionsSchema.safeParse(args[1])
      : updateOptionsSchema.safeParse(args[1]);
    if (!parsedOptions.success) {
      throwIpcError(
        'INVALID_PARAMS',
        channel === 'ghosts:install'
          ? 'expectedPackageSha256 must come from ghosts:inspect'
          : 'expectedPackageSha256, expectedInstalledApproval and expectedInstalledInstanceId are required',
      );
    }

    const confirmations = ports.confirmations();
    if (!confirmations) unavailable('Original plugin confirmation transport unavailable');

    const document = ports.captureDocument(caller);
    if (
      !document
      || document.registration.document !== caller.callerDocument
      || !matchesHostIpcOwnerStamp(caller.owner, document.registration.owner)
    ) {
      unavailable('Original plugin confirmation window unavailable');
    }

    const initialLease = ctx.currentAdmission();
    const initialRuntime = ctx.pluginLifecycleEnvironment?.()?.runtime ?? null;
    if (!initialLease || !initialRuntime || !initialRuntime.current()) {
      unavailable('Plugin runtime unavailable');
    }

    const writeAdmission = captureHostTaskWriteAdmission(ctx.localDbAdmission, caller);
    const assertCurrent = () => {
      document.assertCurrent();
      caller.signal.throwIfAborted();
      caller.assertCallerAuthorized?.();
      assertHostTaskOwner(ctx.localDbAdmission, caller.owner);
      writeAdmission();
      if (ctx.currentAdmission() !== initialLease) {
        unavailable('Plugin admission changed');
      }
      initialLease.assertCurrent();
      if (ctx.pluginLifecycleEnvironment?.()?.runtime !== initialRuntime || !initialRuntime.current()) {
        throwIpcError('OWNER_CHANGED', 'Plugin runtime changed');
      }
    };
    assertCurrent();

    const promptSignal = AbortSignal.any([document.signal, caller.signal]);
    const prompt: GhostInstallConsentPrompt = Object.assign(async (request: Parameters<GhostInstallConsentPrompt>[0]) => {
      assertCurrent();
      let decision: boolean | undefined;
      let invalid = false;
      const answer = await confirmations.installDocument(
        { registration: document.registration, signal: promptSignal, assertCurrent },
        request,
        (source, value) => {
          if (source !== document.registration || decision !== undefined || typeof value !== 'boolean') {
            invalid = true;
          }
          decision = value;
        },
      );
      assertCurrent();
      if (invalid || (answer === true && decision !== true) || (decision !== undefined && answer !== decision)) {
        unavailable('Plugin install confirmation expired');
      }
      return answer === true;
    }, { uiCapabilityApproval: true, composerPetApproval: true });

    return withMountedPluginLifecycle(ctx, caller, document, lifecycle => (
      channel === 'ghosts:install'
        ? lifecycle.install(filePath.data, parsedOptions.data, prompt)
        : lifecycle.update(filePath.data, parsedOptions.data, prompt)
    ));
  }

  return { invoke };
}
