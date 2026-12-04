const ms = (value) => Number.isFinite(value) && value >= 0;
export function projectPiClient(x, scene, write) {
  if (
    scene === 'pi-mcp-chain' &&
    x.role === 'diagnostic' &&
    x.index === 0 &&
    Array.isArray(x.hostCalls)
  ) {
    for (const [i, h] of x.hostCalls.entries()) {
      const peers = x.calls?.filter((c) => c.callId === h.callId && c.scenario === h.scenario);
      if (peers?.length !== 1 || x.hostCalls.filter((p) => p.callId === h.callId).length !== 1)
        continue;
      const wire = peers[0].stdio,
        span = h.clientCall,
        child = h.clientProcessCreate;
      let echo;
      try {
        echo = JSON.parse(h.result.content[0].text);
      } catch {
        continue;
      }
      if (
        !['success', 'failure'].includes(h.scenario) ||
        !Array.isArray(wire) ||
        wire.length !== 2 ||
        wire[0].stage !== 'received' ||
        wire[1].stage !== 'sent' ||
        !Number.isSafeInteger(wire[0].rpcId) ||
        wire[0].rpcId !== wire[1].rpcId ||
        wire.some((w) => w.callId !== h.callId || w.pid !== wire[0].pid) ||
        echo.callId !== h.callId ||
        echo.stdioRpcId !== wire[0].rpcId ||
        !ms(span?.start) ||
        !ms(span.end) ||
        span.end < span.start
      )
        continue;
      if ('clientFrames' in h || 'clock' in h) {
        if (!Array.isArray(h.clientFrames) || h.clientFrames.length !== 2) continue;
        const [send, receive] = h.clientFrames;
        const failed = h.scenario === 'failure';
        if (
          !Number.isSafeInteger(h.clock?.pid) ||
          h.clock.pid <= 0 ||
          !ms(h.clock.timeOrigin) ||
          h.clock.source !== 'performance.now' ||
          h.clock.unit !== 'ms' ||
          send?.phase !== 'send' ||
          send.method !== 'tools/call' ||
          send.callId !== h.callId ||
          receive?.phase !== 'receive' ||
          receive.id !== send.id ||
          send.id !== wire[0].rpcId ||
          !ms(send.at) ||
          !ms(receive.at) ||
          send.at < span.start ||
          receive.at < send.at ||
          receive.at > span.end ||
          receive.hasResult !== true ||
          receive.rpcError !== false ||
          receive.businessError !== failed ||
          h.isError !== failed ||
          wire[1].isError !== failed ||
          echo.scenario !== h.scenario
        )
          continue;
        write(
          'D1.rpc',
          [receive.at - send.at],
          '/hostCalls/' + i + '/clientFrames',
          'pi-stdio-transport-' + h.scenario,
          'pi',
        );
      }
      write(
        'D1.rpc',
        [span.end - span.start],
        '/hostCalls/' + i + '/clientCall',
        'pi-bridge-client-' + h.scenario,
        'pi',
      );
      if (
        child?.pid === wire[0].pid &&
        Number.isSafeInteger(child.pid) &&
        child.pid > 0 &&
        ms(child.at) &&
        child.at <= span.start
      )
        write(
          'D2.coldCall',
          [span.end - child.at],
          '/hostCalls/' + i,
          'pi-bridge-process-create-' + h.scenario,
          'pi',
        );
    }
  }
}
