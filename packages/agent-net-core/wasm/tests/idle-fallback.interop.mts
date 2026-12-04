/**
 * 专用互通测试：两台控制端连同一个真实 UDP 端点，一台的直连被双向阻断，另一台已有请求的回复不能等它切到中转。
 * Rust 双端虚拟时间测时限；这里覆盖共享套接字、宿主定时器和旧核心。AGENT_NET_PEER_WASM 可指定已发布的 core.wasm。
 * 断路前中转只投递手机的首个路径挑战：让手机先单方面换过去，不能让连接号通知提前触发被控端的验证。
 * 单独运行：pnpm exec tsx --test packages/agent-net-core/wasm/tests/idle-fallback.interop.mts（约 3 秒）。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Endpoint, generateIdentity, type Connection, type Link } from '../node.mts';

test('one phone loses its UDP route while another request on the same host completes unchanged', async (context) => {
  const signal = AbortSignal.timeout(8_000);
  const options = { prologue: 'idle-fallback-test', bind: { address: '127.0.0.1' } };
  const peerWasm = process.env.AGENT_NET_PEER_WASM;
  let blockDirect = false;
  const phone = await Endpoint.create({ ...options, identity: generateIdentity(), module: peerWasm ? new WebAssembly.Module(readFileSync(peerWasm)) : undefined,
    intercept: () => blockDirect });
  context.after(() => phone.close());
  const other = await Endpoint.create({ ...options, identity: generateIdentity() });
  context.after(() => other.close());
  const phonePort = phone.address().port;
  const host = await Endpoint.create({ ...options, identity: generateIdentity(),
    accept: { admit: ({ publicKey }) => [phone, other].some(peer => Buffer.from(peer.publicKey).equals(publicKey)) },
    intercept: (_, from) => blockDirect && from.port === phonePort });
  context.after(() => host.close());

  async function connect(peer: Endpoint): Promise<[Connection, Connection]> {
    const accepted = once(host, 'connection', { signal });
    const outgoing = peer.connect(host.publicKey, host.address());
    await once(outgoing, 'established', { signal });
    const [incoming] = await accepted;
    if (!incoming.established) await once(incoming, 'established', { signal });
    return [outgoing, incoming];
  }
  const [roaming, first] = await connect(phone);
  const [steady, second] = await connect(other);
  let hostRelay: Link;
  let firstProbe = true;
  let relayArrival: number | undefined;
  const phoneRelay = phone.createLink(packet => {
    if (!firstProbe && !blockDirect) return;
    firstProbe = false;
    setTimeout(() => {
      if (blockDirect) relayArrival ??= performance.now();
      hostRelay.deliver(packet);
    }, 180);
  });
  hostRelay = host.createLink(packet => setTimeout(() => phoneRelay.deliver(packet), 180));
  context.after(() => { phoneRelay.close(); hostRelay.close(); });
  roaming.setPreferRelay(true);
  const probed = once(roaming, 'probe-rtt', { signal });
  assert.ok(roaming.probe(phoneRelay.address));
  await probed;
  assert.deepEqual(roaming.peerAddress(), phoneRelay.address);
  assert.deepEqual(first.peerAddress(), phone.address());
  await delay(350, undefined, { signal });

  const otherReply = once(steady, 'data', { signal });
  const otherRequest = once(second, 'data', { signal });
  steady.write(Buffer.from('other request'));
  assert.equal(Buffer.from((await otherRequest)[0]).toString(), 'other request');
  assert.deepEqual(roaming.peerAddress(), phoneRelay.address, 'the peer must already be sending over the relay');
  assert.deepEqual(first.peerAddress(), phone.address(), 'the receiver must still be sending directly');
  const cutAt = performance.now();
  blockDirect = true;
  roaming.setPreferRelay(false);
  const recovered = once(first, 'probe-rtt', { signal });
  const arriving = once(first, 'data', { signal });
  roaming.write(Buffer.from('moved'));
  assert.equal(Buffer.from((await arriving)[0]).toString(), 'moved');
  const phoneReply = once(roaming, 'data', { signal });
  first.write(Buffer.from('phone reply'));
  second.write(Buffer.from('other reply'));
  assert.equal(Buffer.from((await otherReply)[0]).toString(), 'other reply');
  assert.deepEqual(first.peerAddress(), phone.address());
  await recovered;
  const switchedAt = performance.now();
  assert.deepEqual(first.peerAddress(), hostRelay.address);
  assert.equal(Buffer.from((await phoneReply)[0]).toString(), 'phone reply');
  assert.deepEqual(second.peerAddress(), other.address());
  assert.equal(second.stats()?.migrations, 0);
  assert.equal(steady.stats()?.migrations, 0);
  assert.equal(second.closed || steady.closed, false);
  assert.ok(relayArrival !== undefined);
  assert.ok(switchedAt - cutAt < 1_000, `fallback took ${switchedAt - cutAt} ms after UDP stopped`);
  context.diagnostic(`360 ms relay: switched ${(switchedAt - relayArrival).toFixed(1)} ms after first relay packet, ${(switchedAt - cutAt).toFixed(1)} ms after blocking UDP; reply delivered in ${(performance.now() - cutAt).toFixed(1)} ms`);
});
