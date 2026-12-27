import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { HOST_ONLY_AGENT_PREFIX, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../shared/interruptedTurn.js';
import { canRecoverDirectSessionOrigin, isKeyedScriptDelivery } from '../queuedInputOrigin.js';
import { isSessionAgentRequestReceipt } from '../autoReviewUserIntent.js';
import { prepareDispatcherReply } from '../archivedDispatcherRestoreCore.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { bindTaskActionInput } from '../taskActionAuthorization.js';

const source = await readFile(new URL('../register.ts', import.meta.url), 'utf8');
const start = source.indexOf('  async function buildSessionControlInputItem(params: {');
const end = source.indexOf('  const workerInputs =', start);
if (start <= 0 || end <= start) throw new Error('Queue builder not found');
const compile = (code: string) => ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const outputText = compile(source.slice(start, end) + '\nreturn buildSessionControlInputItem;');

export function compileRegisterSlice<T>(from: string, to: string, bindings: Record<string, unknown>, result: string): T {
  const sliceStart = source.indexOf(from);
  const sliceEnd = source.indexOf(to, sliceStart);
  if (sliceStart <= 0 || sliceEnd <= sliceStart) throw new Error(`register.ts slice not found: ${from}`);
  const slice = source.slice(sliceStart, sliceEnd);
  const code = result.startsWith('.') ? `return ({${slice}})${result};` : `${slice}\nreturn ${result};`;
  return new Function(...Object.keys(bindings), compile(code))(...Object.values(bindings)) as T;
}

export function createSendToSessionInternal(overrides: Record<string, unknown>) {
  return compileRegisterSlice<(params: Record<string, unknown>) => Promise<{ ok: boolean }>>(
    '  async function sendToSessionInternal(params: {', '  const dispatchBotSessionMessage', {
      assertTaskActionCurrent: async () => {}, hasTaskActionAuthorization: () => false, readTaskActionDispatchReceipt: () => undefined,
      sessionQueueOriginForDispatcher: () => undefined, readSenderIdentity: async () => ({}),
      extractPlainText: (text: string) => text,
      getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } }),
      botSessionLinks: {}, eq: () => undefined, isShadowedCompanionSession: () => false,
      isCompanionShadowed: () => false, assertReviewExternalInputAllowed: async () => {},
      syncBotLanePermission: async () => {}, reconcileBotModelRoute: async () => {},
      runDesktopModelGroupBeforeSend: async () => ({ switched: false }),
      modelChoiceStore: { read: async () => null },
      assertSessionNotRestarting: () => {},
      withSendToSessionLock: (_id: string, run: () => Promise<unknown>) => run(),
      withSendToSessionLockAndWake: (_id: string, run: () => Promise<unknown>, onReleased: () => void) => run().finally(onReleased),
      scheduledModelScope: { restoreBeforeSend: async () => {} },
      isProviderShareAgentDeviceId, isSessionAgentRequestReceipt, canRecoverDirectSessionOrigin, prepareDispatcherReply,
      handoffProvisioningHolder: null,
      ...overrides,
    }, 'sendToSessionInternal');
}

export function createSessionControlInputBuilder(createOpts: Record<string, unknown>) {
  const bindings = {
    buildCreateOptsForQueuedSession: async () => createOpts,
    permissionModeOrAsk: (mode: string) => mode,
    UI_ACTION_TRIGGER_PREFIX, HOST_ONLY_AGENT_PREFIX, bindTaskActionInput, isKeyedScriptDelivery,
  };
  return new Function(...Object.keys(bindings), outputText)(...Object.values(bindings)) as
    (params: Record<string, unknown>) => Promise<AgentInputQueuedMessage>;
}
