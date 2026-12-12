import { afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  read: vi.fn(), start: vi.fn(), gateway: vi.fn(),
  output: [] as string[],
}));
vi.mock('node:fs/promises', () => ({ readFile: h.read }));
vi.mock('../server.js', () => ({ startAgentNetRelay: h.start }));
vi.mock('../notificationBridge.js', () => ({ readNotificationBridgeConfig: () => null, createNotificationBridge: async () => undefined }));
vi.mock('../sharingAuth.js', () => ({ createAgentNetSharingAuth: vi.fn() }));
vi.mock('../gateway.js', () => ({ startRelayGateway: h.gateway }));

afterEach(() => { vi.restoreAllMocks(); h.read.mockReset(); h.start.mockReset(); h.gateway.mockReset(); h.output = []; });

it.each([
  ['ENOENT', 'tls-material', ['--legacy-upstream', 'http://127.0.0.1:47820', '--tls-material', '/private/material.json']],
  ['EACCES', 'bootstrap', ['--bootstrap', '/private/bootstrap.json']],
  ['EADDRINUSE', 'relay', []],
  ['UNTRUSTED_SECRET_VALUE', 'relay', []],
])('reports safe %s diagnostics at %s', async (code, stage, extra) => {
  const argv = process.argv, exitCode = process.exitCode;
  const error = Object.assign(new Error('private address/token/stack must never be logged'), { code });
  h.read.mockRejectedValue(error); h.start.mockRejectedValue(error);
  vi.spyOn(process.stdout, 'write').mockImplementation((value) => { h.output.push(String(value)); return true; });
  try {
    process.argv = ['node', 'agent-net', 'serve', '--data', 'unused-cli-test', ...extra];
    // reset-modules: separate CLI launches must parse fresh argv and run startup again.
    vi.resetModules();
    await import('../cli');
    await vi.waitFor(() => expect(h.output).toHaveLength(1));
    expect(JSON.parse(h.output[0])).toMatchObject({ level: 'error', stage,
      code: code === 'UNTRUSTED_SECRET_VALUE' ? 'STARTUP_FAILED' : code });
    expect(h.output.join('')).not.toMatch(/private|token|stack|UNTRUSTED/);
  } finally { process.argv = argv; process.exitCode = exitCode; }
});

it('passes loopback localUrl (not --public-url) to plain-HTTP gateway when --public-url is set', async () => {
  const argv = process.argv, exitCode = process.exitCode;
  const closeRelay = vi.fn(async () => undefined);
  const closeGateway = vi.fn(async () => undefined);
  h.start.mockResolvedValue({
    url: 'https://relay.example.com',
    localUrl: 'http://127.0.0.1:3348',
    udpAddress: { address: '0.0.0.0', port: 3479 },
    close: closeRelay,
  });
  h.gateway.mockResolvedValue({ port: 8080, close: closeGateway });
  vi.spyOn(process.stdout, 'write').mockImplementation((value) => { h.output.push(String(value)); return true; });
  try {
    process.argv = [
      'node', 'agent-net', 'serve',
      '--data', 'unused-cli-test',
      '--public-url', 'https://relay.example.com',
      '--legacy-upstream', 'http://127.0.0.1:47820',
      '--gateway-plain-http',
      '--gateway-trust-proxy',
      '--gateway-host', '0.0.0.0',
      '--gateway-port', '8080',
    ];
    // reset-modules: separate CLI launches must parse fresh argv and run startup again.
    vi.resetModules();
    await import('../cli');
    await vi.waitFor(() => expect(h.output).toHaveLength(1));
    expect(h.gateway).toHaveBeenCalledWith(expect.objectContaining({
      host: '0.0.0.0',
      port: 8080,
      legacyUrl: 'http://127.0.0.1:47820',
      agentNetUrl: 'http://127.0.0.1:3348',
      trustProxy: true,
    }));
    expect(JSON.parse(h.output[0])).toMatchObject({
      level: 'info',
      port: '3348',
      udpPort: 3479,
    });
  } finally { process.argv = argv; process.exitCode = exitCode; }
});
