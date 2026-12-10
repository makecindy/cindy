import { appendFileSync, existsSync, readFileSync, watchFile, unwatchFile } from 'node:fs';
import { createInterface } from 'node:readline';

const ledger = 'wire.jsonl';
const reply = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'turn/start') {
    const turn = { id: 't' + (existsSync(ledger) ? readFileSync(ledger, 'utf8').trimEnd().split('\n').length + 1 : 1), status: 'inProgress' };
    const { threadId, input } = params;
    appendFileSync(ledger, JSON.stringify({ threadId, input }) + '\n');
    appendFileSync('source-history', JSON.stringify({ threadId, turn, input }) + '\n');
    reply({ id, result: { turn } });
    reply({ method: 'turn/started', params: { threadId, turn } });
    reply({ method: 'item/completed', params: { threadId, turnId: turn.id, item: { type: 'userMessage', id: 'native-' + turn.id, content: input } } });
    const complete = () => {
      unwatchFile('finish-turn');
      reply({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    };
    if (existsSync('finish-turn')) complete();
    else watchFile('finish-turn', { interval: 20, persistent: false }, () => { if (existsSync('finish-turn')) complete(); });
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
