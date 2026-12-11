import assert from 'node:assert/strict';
import test from 'node:test';

import { legacyCustomMcpList } from './maker-mcp.js';

test('legacy custom MCP list keeps only HTTP/SSE servers and their v1 fields', () => {
  const result = legacyCustomMcpList({
    servers: [
      {
        id: 'remote-tools',
        name: 'Remote tools',
        transport: 'http',
        url: 'https://tools.example.com/mcp',
        headers: { Authorization: 'Bearer fixture' },
        available: false,
      },
      {
        id: 'local-tools',
        name: 'Local tools',
        transport: 'stdio',
        url: '',
        headers: {},
        stdio: { command: 'npx', args: ['-y', 'local-tools'], env: {} },
        readError: 'stdio-unreadable',
      },
    ],
    agentKind: 'pi',
  });
  assert.deepEqual(result, {
    agentKind: 'pi',
    servers: [
      {
        id: 'remote-tools',
        name: 'Remote tools',
        transport: 'http',
        url: 'https://tools.example.com/mcp',
        headers: { Authorization: 'Bearer fixture' },
        available: false,
      },
    ],
  });
});
