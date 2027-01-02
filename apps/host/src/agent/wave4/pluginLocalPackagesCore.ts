import { z } from 'zod';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DownloadProgress } from '../../../../desktop/src/shared/downloadProgress.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import {
  GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL,
  type GithubPluginReleaseInstallResult,
  type GithubPluginReleaseResult,
} from '../../../../desktop/src/shared/githubPluginRelease.js';
import type { HostAssemblyContext } from '../../assembly/context.js';
import { withMountedPluginLifecycle } from '../../assembly/plugins-mount.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { hostOutbound } from '../../outbound.mjs';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

export const WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS = [
  'ghosts:install',
  'ghosts:update',
  'ghosts:install-github-release',
  'ghosts:github-release',
] as const;

export type Wave4PluginLocalPackageChannel = (typeof WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS)[number];

type MountContext = Pick<
  HostAssemblyContext,
  'currentAdmission' | 'profileDir' | 'localDbAdmission' | 'pluginLifecycleEnvironment'
>;

type InstallConfirmations = Pick<ReturnType<typeof createHostConfirmations>, 'installDocument' | 'sendPromptToDocument'>;

export interface Wave4PluginLocalPackagesPorts {
  confirmations(): InstallConfirmations | null;
  captureDocument(caller: HostIpcHandlerContext): RequestDocumentScope | null;
  readGithubToken?(caller: HostIpcHandlerContext): Promise<string | null>;
  githubFetch?: typeof fetch;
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

const githubInstallUrlSchema = z.string().max(512);
const githubInstallRequestIdSchema = z.string().max(128);
const githubReleaseActionSchema = z.enum(['check', 'update']);
const githubAssetIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

function unavailable(message = 'Original plugin package operation unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createWave4PluginLocalPackages(ports: Wave4PluginLocalPackagesPorts) {
  const githubFetch = ports.githubFetch ?? (hostOutbound.outboundFetch as typeof fetch);

  async function invoke(
    ctx: MountContext,
    caller: HostIpcHandlerContext,
    channel: Wave4PluginLocalPackageChannel,
    args: readonly unknown[],
    readTokenOverride?: (caller: HostIpcHandlerContext) => Promise<string | null>,
  ): Promise<{ ghost: InstalledGhost } | GithubPluginReleaseInstallResult | GithubPluginReleaseResult> {
    if (
      caller.caller !== 'local'
      || !caller.callerDocument
      || !caller.registerReplyCheck
      || !caller.assertCallerAuthorized
      || getDeviceLinkInvokeContext()
    ) {
      throwIpcError('PERMISSION_DENIED', 'Original local window required');
    }

    let localRequest:
      | { kind: 'install'; filePath: string; options: z.infer<typeof installOptionsSchema> }
      | { kind: 'update'; filePath: string; options: z.infer<typeof updateOptionsSchema> }
      | { kind: 'install-github-release'; url: string; requestId: string }
      | { kind: 'github-release'; action: 'check' | 'update'; instanceId: string; expectedAssetId?: number };

    if (channel === 'ghosts:install' || channel === 'ghosts:update') {
      const filePath = filePathSchema.safeParse(args[0]);
      if (!filePath.success) {
        throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
      }
      if (channel === 'ghosts:install') {
        const parsed = installOptionsSchema.safeParse(args[1]);
        if (!parsed.success) throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
        localRequest = { kind: 'install', filePath: filePath.data, options: parsed.data };
      } else {
        const parsed = updateOptionsSchema.safeParse(args[1]);
        if (!parsed.success) {
          throwIpcError('INVALID_PARAMS', 'expectedPackageSha256, expectedInstalledApproval and expectedInstalledInstanceId are required');
        }
        localRequest = { kind: 'update', filePath: filePath.data, options: parsed.data };
      }
    } else if (channel === 'ghosts:install-github-release') {
      if (args[0] !== 'install') throwIpcError('INVALID_PARAMS', 'Unknown release install action');
      const url = githubInstallUrlSchema.safeParse(args[1]);
      const requestId = githubInstallRequestIdSchema.safeParse(args[2]);
      if (!url.success || !requestId.success) {
        throwIpcError('INVALID_PARAMS', 'url and requestId must be strings');
      }
      localRequest = { kind: 'install-github-release', url: url.data, requestId: requestId.data };
    } else {
      const action = githubReleaseActionSchema.safeParse(args[0]);
      const instanceId = tokenSchema.safeParse(args[1]);
      if (!action.success || !instanceId.success) {
        throwIpcError('INVALID_PARAMS', 'Unknown release action');
      }
      let expectedAssetId: number | undefined;
      if (action.data === 'update') {
        const parsedAsset = githubAssetIdSchema.safeParse(args[2]);
        if (!parsedAsset.success) throwIpcError('INVALID_PARAMS', 'Select a checked GitHub release first');
        expectedAssetId = parsedAsset.data;
      } else if (args[2] !== undefined) {
        const parsedAsset = githubAssetIdSchema.safeParse(args[2]);
        if (!parsedAsset.success) throwIpcError('INVALID_PARAMS', 'Invalid release asset id');
        expectedAssetId = parsedAsset.data;
      }
      localRequest = { kind: 'github-release', action: action.data, instanceId: instanceId.data, expectedAssetId };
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

    const readToken = async (): Promise<string | null> => {
      assertCurrent();
      const reader = ports.readGithubToken ?? readTokenOverride;
      if (!reader) return null;
      const token = await reader(caller);
      assertCurrent();
      return token;
    };

    const publishProgress = (instanceId: string, progress: DownloadProgress) => {
      try {
        assertCurrent();
        confirmations.sendPromptToDocument(document.registration, GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, {
          instanceId,
          progress,
        });
      } catch {
      }
    };

    return withMountedPluginLifecycle(ctx, caller, document, lifecycle => {
      if (localRequest.kind === 'install') return lifecycle.install(localRequest.filePath, localRequest.options, prompt);
      if (localRequest.kind === 'update') return lifecycle.update(localRequest.filePath, localRequest.options, prompt);
      const github = { fetch: githubFetch, readToken, publish: publishProgress };
      if (localRequest.kind === 'install-github-release') {
        return lifecycle.installGithub(localRequest.url, localRequest.requestId, prompt, github);
      }
      return lifecycle.githubRelease(
        localRequest.action,
        localRequest.instanceId,
        localRequest.expectedAssetId,
        prompt,
        github,
      );
    });
  }

  return { invoke };
}
