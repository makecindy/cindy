import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [ledger, fault] = process.argv.slice(2);
const request = JSON.parse(readFileSync(0, 'utf8'));
const n = existsSync(ledger) ? readFileSync(ledger, 'utf8').trimEnd().split('\n').length + 1 : 1;
const accepted = n > 1 || !['missing', 'capacity-empty', '429-empty'].includes(fault);
const turnId = 'live-' + n;
const { threadId, input } = request.params;
appendFileSync(ledger, JSON.stringify({ n, threadId, input, accepted, history: accepted }) + '\n');
if (fault === 'disconnect' && n === 1) process.exit(0);
const response = !accepted && fault === 'missing'
  ? { error: { code: -32000, message: 'thread not found' } } : { result: { turn: { id: turnId } } };
const replies: unknown[] = [{ id: request.id, ...response }];
if (!('error' in response)) {
  replies.push({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
  if (accepted) replies.push({ method: 'item/completed', params: { threadId, turnId,
    item: { id: 'user', type: 'userMessage', content: input } } });
  if ((fault.startsWith('capacity') || fault.startsWith('429')) && n === 1) {
    replies.push({ method: 'error', params: { threadId, turnId, willRetry: false, error: {
      message: fault.startsWith('429') ? 'exceeded retry limit, last status: 429 Too Many Requests' : 'Selected model is at capacity. Please try a different model.',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    } } });
  } else {
    if (fault === 'yield' && n === 1) replies.push({ method: 'item/completed', params: { threadId, turnId,
      item: { id: 'exec', type: 'commandExecution', command: 'example', status: 'completed',
        aggregatedOutput: 'Script running with cell ID 226\nWall time 1.0 seconds\nOutput:\n' } } });
    replies.push({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
}
process.stdout.write(JSON.stringify(replies));
