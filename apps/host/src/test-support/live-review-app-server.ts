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
    const turn = { id: 't' + (existsSync(ledger) ? readFileSync(ledger, 'utf8').trimEnd().split('\n').length + 1 : 1), status: 'inProgress' };
    const { threadId, input } = params;
    appendFileSync(ledger, JSON.stringify({ threadId, input }) + '\n');
    reply({ id, result: { turn } });
    reply({ method: 'turn/started', params: { threadId, turn } });
    if (['findings:absent', 'findings:late', '/findings-identical'].includes(input[0]?.text)) {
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
    reply({ id, result: { turnId: expectedTurnId } });
    record(threadId, expectedTurnId, input, 'steer');
    if (pending.input[0].text === 'findings:late') record(threadId, expectedTurnId, pending.input, 'original');
    reply({ method: 'turn/completed', params: { threadId, turn: { id: expectedTurnId, status: 'completed' } } });
    pending = undefined;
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
