import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';

/** Only a dedicated loopback server is changed. No global proxy/network/settings mutation. */
export async function createWorkloadProvider({
  ownerId,
  runId = null,
  processInstanceId = null,
  clockDomain = 'workload-provider:' + randomUUID(),
  onReceipt = () => {},
  maxBodyBytes = 8 * 1024 * 1024,
}) {
  let operation = null,
    sequence = 0,
    closed = false;
  const timers = new Set(),
    sockets = new Set(),
    pending = new Map();
  const server = createServer((req, res) => {
    const bound = operation; // Capture at request acceptance; a later round cannot relabel this request.
    let size = 0;
    const hash = createHash('sha256'),
      parts = [];
    req.on('data', (part) => {
      size += part.length;
      hash.update(part);
      if (size <= maxBodyBytes) parts.push(part);
      else req.destroy();
    });
    req.on('end', () => {
      if (!bound || closed) {
        res.writeHead(409);
        res.end();
        return;
      }
      const request = ++sequence;
      pending.set(res, { bound, request });
      res.once('close', () => {
        pending.delete(res);
        onReceipt({
          ownerId,
          operationId: bound.id,
          request,
          boundary: 'request-closed',
          completed: res.writableEnded,
        });
      });
      onReceipt({
        ownerId,
        operationId: bound.id,
        request,
        bodyBytes: size,
        sha256: hash.digest('hex'),
        boundary: 'loopback-server-received',
      });
      const fault = bound.fault?.remaining > 0 ? bound.fault : null;
      if (fault) {
        fault.remaining--;
        onReceipt({
          ownerId,
          operationId: bound.id,
          request,
          fault: fault.kind,
          boundary: 'fault-applied',
        });
        if (fault.kind === 'disconnect') {
          req.socket.destroy();
          return;
        }
        if (fault.kind === 'hang') return; // cancel/close destroys only this owned connection
        if (fault.kind === 'http-error') {
          res.writeHead(fault.status, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end(
            JSON.stringify({
              error: { type: 'local_workload_error', message: 'controlled local provider failure' },
            }),
          );
          return;
        }
      }
      const answer = async () => {
        if (res.destroyed || closed) return;
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(parts).toString());
        } catch {
          res.writeHead(400);
          res.end();
          return;
        }
        const action = bound.actions[bound.cursor++];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (delta, finish = null) =>
          res.write(
            'data: ' +
              JSON.stringify({
                id: `local-${request}`,
                object: 'chat.completion.chunk',
                created: 0,
                model: 'workload',
                choices: [{ index: 0, delta, finish_reason: finish }],
                ...(finish
                  ? { usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }
                  : {}),
              }) +
              '\n\n',
          );
        if (action?.tool) {
          if (!parsed.tools?.some((tool) => tool.function?.name === action.tool)) {
            frame({ role: 'assistant', content: 'Requested native tool unavailable' }, 'stop');
          } else {
            onReceipt({
              ownerId,
              operationId: bound.id,
              request,
              boundary: 'native-tool-issued',
              callId: `call-${request}`,
              toolName: action.tool,
              actionSha256: createHash('sha256').update(JSON.stringify(action)).digest('hex'),
            });
            frame({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call-${request}`,
                  type: 'function',
                  function: { name: action.tool, arguments: JSON.stringify(action.args) },
                },
              ],
            });
            frame({}, 'tool_calls');
          }
        } else {
          const count = bound.stream.chunks ?? bound.output.length;
          const first = performance.now();
          let last = first,
            emitted = 0,
            bytes = 0;
          onReceipt({
            ownerId,
            operationId: bound.id,
            request,
            boundary: 'stream-start',
            firstMonotonicMs: first,
            clock: 'provider-performance.now',
          });
          try {
            for (let i = 0; i < count; i++) {
              if (res.destroyed || closed) return;
              const text = bound.output[i % bound.output.length];
              const content = bound.stream.chunkBytes
                ? fitUtf8(text, bound.stream.chunkBytes)
                : text;
              frame({ content });
              last = performance.now();
              emitted++;
              bytes += Buffer.byteLength(content);
              if (bound.stream.intervalMs && i < count - 1)
                await new Promise((resolve) => {
                  const done = () => {
                    clearTimeout(timer);
                    timers.delete(timer);
                    res.off('close', done);
                    resolve();
                  };
                  const timer = setTimeout(done, bound.stream.intervalMs);
                  timers.add(timer);
                  res.once('close', done);
                });
            }
          } finally {
            onReceipt({
              ownerId,
              operationId: bound.id,
              request,
              boundary: 'stream-window',
              firstMonotonicMs: first,
              lastMonotonicMs: last,
              chunks: emitted,
              utf8Bytes: bytes,
              completed: emitted === count,
              clock: 'provider-performance.now',
            });
          }
          frame({}, 'stop');
        }
        res.end('data: [DONE]\n\n');
      };
      if (fault?.kind === 'delay') {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void answer().catch(() => res.destroy());
        }, fault.delayMs);
        timers.add(timer);
      } else void answer().catch(() => res.destroy());
    });
    req.on('error', () => {});
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    begin({ id, actions = [], output = ['Local workload complete.'], fault = null, stream = {} }) {
      if (closed) throw new Error('provider closed');
      if (
        !Array.isArray(output) ||
        !output.length ||
        output.some((s) => typeof s !== 'string') ||
        output.reduce((n, s) => n + Buffer.byteLength(s), 0) > 1024 * 1024
      )
        throw new Error('Invalid bounded output');
      if (
        fault &&
        (!['delay', 'disconnect', 'hang', 'http-error'].includes(fault.kind) ||
          !Number.isInteger(fault.count ?? 1) ||
          (fault.count ?? 1) < 1 ||
          (fault.count ?? 1) > 8)
      )
        throw new Error('invalid bounded fault');
      if (
        fault?.kind === 'delay' &&
        (!Number.isFinite(fault.delayMs) || fault.delayMs < 0 || fault.delayMs > 30000)
      )
        throw new Error('invalid bounded delay');
      if (fault?.kind === 'http-error' && ![400, 409, 413, 429, 500, 503].includes(fault.status))
        throw new Error('unsupported controlled status');
      for (const [name, max] of [
        ['chunks', 10000],
        ['chunkBytes', 65536],
        ['intervalMs', 30000],
      ])
        if (
          stream[name] !== undefined &&
          (!Number.isSafeInteger(stream[name]) ||
            stream[name] < (name === 'intervalMs' ? 0 : 1) ||
            stream[name] > max)
        )
          throw new Error('Invalid stream budget');
      if (
        (stream.chunks ?? output.length) *
          (stream.chunkBytes ?? Math.max(...output.map((s) => Buffer.byteLength(s)))) >
        16 * 1024 * 1024
      )
        throw new Error('Stream byte budget exceeded');
      operation = {
        id,
        actions,
        output,
        stream,
        cursor: 0,
        fault: fault ? { ...fault, remaining: fault.count ?? 1 } : null,
      };
    },
    async restore() {
      const bound = operation;
      if (bound) bound.fault = null;
      for (const state of pending.values()) state.bound.fault = null;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      const waits = [];
      for (const [res] of pending)
        if (!res.writableEnded) {
          waits.push(once(res, 'close'));
          res.destroy();
        }
      await Promise.all(waits);
      const pendingRequests = [...pending.keys()].filter((res) => !res.writableEnded).length;
      const receipt = {
        runId,
        ownerId,
        processInstanceId,
        clockDomain,
        monotonicMs: performance.now(),
        restored: pendingRequests === 0,
        confirmed: pendingRequests === 0,
        requestOnly: false,
        operationId: bound?.id ?? null,
        boundary: 'fault-restored',
        scope: 'all-owned-operations',
        pendingRequests,
      };
      onReceipt(receipt);
      return receipt;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function fitUtf8(text, budget) {
  let used = 0,
    result = '';
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (used + bytes > budget) break;
    result += char;
    used += bytes;
  }
  return result + 'x'.repeat(budget - used);
}
