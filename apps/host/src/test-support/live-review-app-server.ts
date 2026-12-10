import { appendFileSync, existsSync, readFileSync, watchFile, unwatchFile } from 'node:fs';
import { createInterface } from 'node:readline';

const ledger = 'wire.jsonl';
const reply = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + '\n');
let pending: { turnId: string; input: { type: string; text: string }[] } | undefined;
const record = (threadId: string, turnId: string, input: unknown, itemId: string) => {
  appendFileSync('source-history', JSON.stringify({ threadId, turnId, input, itemId }) + '\n');
  reply({ method: 'item/completed', params: { threadId, turnId, item: { type: 'userMessage', id: itemId, content: Array.isArray(input) ? input.map(p => ({ ...p, text_elements: [] })) : input } } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'turn/start') {
    const { threadId, input } = params;
    if (input[0]?.text === 'fail-start-without-id') {
      reply({ id, error: { code: -32000, message: 'temporary start error' } });
      continue;
    }
    const turn = { id: 't' + (existsSync(ledger) ? readFileSync(ledger, 'utf8').trimEnd().split('\n').length + 1 : 1), status: 'inProgress' };
    appendFileSync(ledger, JSON.stringify({ threadId, input }) + '\n');
    if (input[0]?.text === 'findings:buffered-before-reply') {
      reply({ method: 'turn/started', params: { threadId, turn } });
      record(threadId, turn.id, input, 'native-' + turn.id);
      reply({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
      reply({ id, result: { turn } });
      continue;
    }
    reply({ id, result: { turn } });
    reply({ method: 'turn/started', params: { threadId, turn } });
    if (['findings:absent', 'findings:late', '/findings-identical', '/findings-identical-live'].includes(input[0]?.text)) {
      pending = { turnId: turn.id, input };
      reply({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, itemId: 'ready', delta: 'ready for steer' } });
      continue;
    }
    record(threadId, turn.id, input, 'native-' + turn.id);
    const complete = () => {
      unwatchFile('finish-turn');
      reply({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    };
    if (existsSync('finish-turn')) complete();
    else watchFile('finish-turn', { interval: 20, persistent: false }, () => { if (existsSync('finish-turn')) complete(); });
    continue;
  }
  if (method === 'turn/steer' && pending) {
    const { threadId, input, expectedTurnId } = params;
    if (pending.turnId !== expectedTurnId) throw new Error('Unexpected steer turn');
    const pendingInput = pending.input;
    const mode = pendingInput[0].text;
    pending = undefined;
    record(threadId, expectedTurnId, input, 'steer');
    if (mode === '/findings-identical-live') {
      let finished = false;
      const completeAfterSteer = () => {
        if (finished) return;
        finished = true;
        unwatchFile('finish-identical-live');
        reply({ method: 'item/started', params: { threadId, turnId: expectedTurnId, item: {
          id: 'tool-after-steer', type: 'commandExecution', command: 'echo after-steer', status: 'inProgress', aggregatedOutput: '',
        } } });
        reply({ method: 'item/completed', params: { threadId, turnId: expectedTurnId, item: {
          id: 'tool-after-steer', type: 'commandExecution', command: 'echo after-steer', status: 'completed', aggregatedOutput: 'tool-output-after-steer',
        } } });
        reply({ method: 'item/agentMessage/delta', params: { threadId, turnId: expectedTurnId, itemId: 'reply-after-steer', delta: 'assistant-reply-after-steer' } });
        reply({ method: 'item/completed', params: { threadId, turnId: expectedTurnId, item: {
          id: 'reply-after-steer', type: 'agentMessage', text: 'assistant-reply-after-steer',
        } } });
        reply({ method: 'turn/completed', params: { threadId, turn: { id: expectedTurnId, status: 'completed' } } });
      };
      watchFile('finish-identical-live', { interval: 20, persistent: false }, () => { if (existsSync('finish-identical-live')) completeAfterSteer(); });
      reply({ id, result: { turnId: expectedTurnId } });
      if (existsSync('finish-identical-live')) completeAfterSteer();
      continue;
    }
    if (mode === 'findings:late') record(threadId, expectedTurnId, pendingInput, 'original');
    reply({ id, result: { turnId: expectedTurnId } });
    reply({ method: 'turn/completed', params: { threadId, turn: { id: expectedTurnId, status: 'completed' } } });
    continue;
  }
  const results: Record<string, unknown> = {
    initialize: { userAgent: 'fixture', codexHome: process.cwd(), platformOs: process.platform },
    'thread/start': { thread: { id: 'source-thread' }, model: 'gpt-5.4', modelProvider: 'openai', cwd: process.cwd() },
    'thread/resume': { thread: { id: params?.threadId }, model: 'gpt-5.4', modelProvider: 'openai', cwd: process.cwd() },
    'skills/list': { data: (params?.cwds ?? []).map((cwd: string) => ({ cwd, skills: [], errors: [] })) },
    'model/list': { data: [], nextCursor: null }, 'mcpServerStatus/list': { data: [], nextCursor: null },
    'config/read': { config: { cli_auth_credentials_store: 'ephemeral', features: { memories: false } } },
    'thread/unsubscribe': { status: 'unsubscribed' },
  };
  reply({ id, result: results[method] ?? {} });
}
