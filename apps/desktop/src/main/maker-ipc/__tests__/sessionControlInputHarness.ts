import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { HOST_ONLY_AGENT_PREFIX, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../shared/interruptedTurn.js';
import { isKeyedScriptDelivery } from '../queuedInputOrigin.js';
import { bindTaskActionInput } from '../taskActionAuthorization.js';

const source = await readFile(new URL('../register.ts', import.meta.url), 'utf8');
const start = source.indexOf('  async function buildSessionControlInputItem(params: {');
const end = source.indexOf('  const workerInputs =', start);
if (start <= 0 || end <= start) throw new Error('Queue builder not found');
const outputText = ts.transpileModule(source.slice(start, end) + '\nreturn buildSessionControlInputItem;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

export function createSessionControlInputBuilder(createOpts: Record<string, unknown>) {
  const bindings = {
    buildCreateOptsForQueuedSession: async () => createOpts,
    permissionModeOrAsk: (mode: string) => mode,
    UI_ACTION_TRIGGER_PREFIX, HOST_ONLY_AGENT_PREFIX, bindTaskActionInput, isKeyedScriptDelivery,
  };
  return new Function(...Object.keys(bindings), outputText)(...Object.values(bindings)) as
    (params: Record<string, unknown>) => Promise<AgentInputQueuedMessage>;
}
