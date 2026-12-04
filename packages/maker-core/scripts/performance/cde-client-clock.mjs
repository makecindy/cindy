import { channel } from 'node:diagnostics_channel';

// Only retain a create observation if the spawned child's argv and the later
// stdio response identify the same fixture instance.
export async function withClientClock(
  event,
  fixture,
  evidence,
  connect,
  clock = () => performance.now(),
) {
  const created = [];
  const dc = channel('child_process');
  function observe({ process: child }) {
    const at = clock();
    child.once('spawn', () => {
      if (child.spawnargs?.includes(fixture) && child.spawnargs?.includes(evidence))
        created.push({ pid: child.pid, at });
    });
  }
  dc.subscribe(observe);
  try {
    const response = await connect(async (client, request) => {
      const transport = client.transport;
      const send = transport.send, receive = transport.onmessage;
      const frames = [];
      transport.send = function(message, ...args) {
        if (message.method === 'tools/call' && message.params?.arguments?.callId === event.callId) {
          frames.push({ phase:'send', id:message.id, at:clock(), method:message.method, callId:event.callId });
        }
        return send.call(this,message,...args);
      };
      transport.onmessage = function(message,...args) {
        if (frames.some(f=>f.phase==='send' && f.id===message.id) && ('result' in message || 'error' in message))
          frames.push({ phase:'receive', id:message.id, at:clock(), hasResult:'result' in message,
            rpcError:'error' in message, businessError:message.result?.isError===true });
        return receive.call(this,message,...args);
      };
      event.clientFrames=frames;
      event.clock={pid:process.pid,timeOrigin:performance.timeOrigin,unit:'ms',source:'performance.now'};
      try {
        const start = clock();
        const result = await client.callTool(request);
        event.clientCall = { start, end: clock() };
        return result;
      } finally {
        transport.send=send;
        transport.onmessage=receive;
      }
    });
    if (created.length === 1) event.clientProcessCreate = created[0];
    return response;
  } finally {
    dc.unsubscribe(observe);
  }
}
