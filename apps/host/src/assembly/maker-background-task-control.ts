import type { BackgroundTaskOutputSource } from '../../../desktop/src/main/background-task-output/reader.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import {
  readBackgroundTaskSessionRow, type BackgroundTaskReadSources,
} from '../../../desktop/src/main/maker-ipc/backgroundTaskReadsCore.js';
import {
  MAKER_BACKGROUND_TASK_CONTROL_RESULT_FIELDS, makerBackgroundTaskControlIpcBindings, type MakerBackgroundTaskControlDeps,
} from '../ipc-bindings/maker-background-task-control.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly backgroundTaskControl: MakerBackgroundTaskControlDeps; }
}

type ActiveSession = NonNullable<ReturnType<BackgroundTaskReadSources['findActiveSession']>> & { readonly id: string };

export interface HostBackgroundTaskReadPorts {
  readonly maker: () => {
    listActiveSessions(): readonly ActiveSession[];
    getSession(sessionId: string): BackgroundTaskOutputSource | undefined;
  } | null | undefined;
  readonly db: () => DbClient;
  readonly homeDir: () => string;
}

export function hostBackgroundTaskReadSources(ports: HostBackgroundTaskReadPorts): BackgroundTaskReadSources {
  return {
    findActiveSession: sessionId => ports.maker()?.listActiveSessions().find(session => session.id === sessionId),
    getLiveSession: sessionId => ports.maker()?.getSession(sessionId),
    readSessionRow: sessionId => readBackgroundTaskSessionRow(ports.db(), sessionId),
    homeDir: () => ports.homeDir(),
  };
}

export const makerBackgroundTaskControlAssembly = {
  ports: { backgroundTaskControl: 'eager' },
  family: 'maker-background-task-control',
  resultFields: MAKER_BACKGROUND_TASK_CONTROL_RESULT_FIELDS,
  replyChannels: ['maker:agent-task:stop', 'maker:pi-subagent:control'],
  replyScope: ctx => captureReplyIdentity(() => ctx.profileHoldGeneration()),
  bind: ctx => makerBackgroundTaskControlIpcBindings(ctx.backgroundTaskControl),
} satisfies HostFamilyAssembly;
