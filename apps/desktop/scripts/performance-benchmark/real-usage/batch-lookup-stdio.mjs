import { createHmac, randomBytes, randomUUID, createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
const [directory, scope, lease] = process.argv.slice(2);
const instance = randomUUID(),
  key = randomBytes(32);
const epoch = performance.timeOrigin;
const peer = randomBytes(6).readUIntBE(0, 6) + 1;
function record(event) {
  if (lease) {
    try {
      if (readFileSync(lease, 'utf8') !== scope) process.exit(0);
    } catch {
      process.exit(0);
    }
  }
  appendFileSync(
    join(directory, instance + '.jsonl'),
    JSON.stringify({ instance, peer, pid: process.pid, at: performance.now(), ...event }) + '\n',
  );
}
record({ phase: 'runtime-ready', epoch });
const tool = {
  name: 'lookup_batch',
  description:
    'Look up a synthetic batch record by its ticket and return its public batch identifier in the VALIDATION field.',
  inputSchema: {
    type: 'object',
    properties: { ticket: { type: 'string' } },
    required: ['ticket'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};
for await (const line of createInterface({ input: process.stdin })) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    continue;
  }
  if (req.id == null) continue;
  const { id, method, params } = req;
  record({ phase: 'received', id, method });
  let result, error;
  if (method === 'initialize')
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'cindy-batch-lookup', version: '1' },
    };
  else if (method === 'tools/list') result = { tools: [tool] };
  else if (method === 'ping') result = {};
  else if (
    method === 'tools/call' &&
    params?.name === tool.name &&
    typeof params.arguments?.ticket === 'string' &&
    params.arguments.ticket.startsWith(scope + '-') &&
    /^[a-f0-9-]{65}$/.test(params.arguments.ticket)
  ) {
    const ticket = params.arguments.ticket;
    const started = performance.now();
    const code = createHmac('sha256', key).update(ticket).digest('hex').slice(0, 32);
    const finished = performance.now();
    record({
      phase: 'lookup',
      id,
      method,
      ticket,
      started,
      finished,
      codeHash: createHash('sha256').update(code).digest('hex'),
    });
    result = { content: [{ type: 'text', text: 'VALIDATION=' + code }] };
  } else error = { code: -32602, message: 'Unsupported read-only request' };
  if (result) result._meta = { cindyReadOnlyProbe: { instance: peer } };
  if (method === 'tools/call' && result) record({ phase: 'result-ready', id, method });
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n',
  );
  record({ phase: 'sent', id, method });
}
