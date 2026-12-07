import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { createWechatMcpServer } from '../cindy_wechatMcpServer';
import type { WechatBotMcpHostDeps } from '../types';

describe('cindy_wechat proactive routing', () => {
  it('sends only to the host-resolved known peer and exposes a rejection reason', async () => {
    const sendMessage = vi.fn<WechatBotMcpHostDeps['sendMessage']>()
      .mockResolvedValueOnce({ ok: true, messageId: 'msg-1' })
      .mockResolvedValueOnce({ ok: false, reason: 'SEND_REJECTED:1205' });
    const server = createWechatMcpServer({
      getActivePeerIdForSession: () => null,
      getMostRecentPeerId: () => 'peer-history',
      getPeerId: () => 'peer-session',
      sendMessage,
      sendFile: vi.fn(),
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wechat-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const result = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'send_message_to_user', args: { text: 'hello' } },
      });
      expect(sendMessage).toHaveBeenCalledWith('peer-session', 'hello');
      expect(JSON.stringify(result)).toContain('msg-1');

      // #7791, unit: the protocol test stops at the iLink error. A rejected
      // host send must carry its reason through the actual MCP tool response.
      const rejected = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'send_message_to_user', args: { text: 'hello' } },
      });
      expect(rejected).toMatchObject({
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false, errorCode: 'SEND_FAILED', error: 'SEND_REJECTED:1205',
          }, null, 2),
        }],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('fails closed when no peer has ever been observed', async () => {
    const sendMessage = vi.fn();
    const server = createWechatMcpServer({
      getActivePeerIdForSession: () => null,
      getMostRecentPeerId: () => null,
      getPeerId: () => null,
      sendMessage,
      sendFile: vi.fn(),
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wechat-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const result = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'send_message_to_user', args: { text: 'hello' } },
      });
      expect(JSON.stringify(result)).toContain('NO_PEER_CONTEXT');
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('sends a working-directory file only to the host-resolved peer', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-mcp-'));
    const absPath = path.join(workingDir, 'preview.png');
    await fs.writeFile(absPath, 'png-bytes');
    const sendFile = vi.fn(async () => ({ ok: true, messageId: 'media-1' }));
    const server = createWechatMcpServer({
      getActivePeerIdForSession: () => null,
      getMostRecentPeerId: () => 'peer-history',
      getPeerId: () => 'peer-session',
      sendMessage: vi.fn(),
      sendFile,
      workingDir,
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wechat-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const call = await client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'send_file_to_user',
          args: { absPath, displayName: 'result.png' },
        },
      });
      expect(sendFile).toHaveBeenCalledWith('peer-session', await fs.realpath(absPath), 'result.png');
      expect(JSON.stringify(call)).toContain('media-1');
    } finally {
      await client.close();
      await server.close();
      await fs.rm(workingDir, { recursive: true, force: true });
    }
  });

  it('accepts a stringified args payload from a bridge that serializes the whole args object', async () => {
    // #15123, unit: the generic call_tool envelope is the same shape every other
    // lizi-mcps server declares through jsonObjectArg — a bridge that stringifies
    // the inner args must still reach the tool instead of -32602 at the MCP edge.
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-mcp-'));
    const absPath = path.join(workingDir, 'preview.png');
    await fs.writeFile(absPath, 'png-bytes');
    const sendFile = vi.fn(async () => ({ ok: true, messageId: 'media-1' }));
    const server = createWechatMcpServer({
      getActivePeerIdForSession: () => null,
      getMostRecentPeerId: () => 'peer-history',
      getPeerId: () => 'peer-session',
      sendMessage: vi.fn(),
      sendFile,
      workingDir,
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wechat-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const call = await client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'send_file_to_user',
          args: JSON.stringify({ absPath, displayName: 'result.png' }),
        },
      });
      expect(sendFile).toHaveBeenCalledWith('peer-session', await fs.realpath(absPath), 'result.png');
      expect(JSON.stringify(call)).toContain('media-1');
    } finally {
      await client.close();
      await server.close();
      await fs.rm(workingDir, { recursive: true, force: true });
    }
  });

  it('rejects non-image files outside the working directory but sends images from any path', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-workdir-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-outside-'));
    const outsidePath = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsidePath, 'not-for-wechat');
    const sendFile = vi.fn();
    const server = createWechatMcpServer({
      getActivePeerIdForSession: () => null,
      getMostRecentPeerId: () => 'peer-history',
      getPeerId: () => 'peer-session',
      sendMessage: vi.fn(),
      sendFile,
      workingDir,
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'wechat-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const call = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'send_file_to_user', args: { absPath: outsidePath } },
      });
      expect(JSON.stringify(call)).toContain('PATH_OUT_OF_BOUNDS');
      expect(sendFile).not.toHaveBeenCalled();
      // Images follow the chat rule: Cindy's own chat shows any local image, so WeChat may send it.
      const imagePath = path.join(outsideDir, 'preview.png');
      await fs.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      sendFile.mockResolvedValue({ ok: true, messageId: 'm1' });
      await client.callTool({ name: 'call_tool', arguments: { name: 'send_file_to_user', args: { absPath: imagePath } } });
      expect(sendFile).toHaveBeenCalledWith('peer-session', await fs.realpath(imagePath), undefined);
      // A renamed document is still a document.
      const disguised = path.join(outsideDir, 'secret.png');
      await fs.writeFile(disguised, 'not-for-wechat');
      sendFile.mockClear();
      const blocked = await client.callTool({ name: 'call_tool', arguments: { name: 'send_file_to_user', args: { absPath: disguised } } });
      expect(JSON.stringify(blocked)).toContain('PATH_OUT_OF_BOUNDS');
      expect(sendFile).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
      await Promise.all([
        fs.rm(workingDir, { recursive: true, force: true }),
        fs.rm(outsideDir, { recursive: true, force: true }),
      ]);
    }
  });
});
