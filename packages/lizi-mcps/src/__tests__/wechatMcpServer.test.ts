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
      const imagePath = path.join(outsideDir, 'preview.png');
      await fs.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      sendFile.mockResolvedValue({ ok: true, messageId: 'm1' });
      await client.callTool({ name: 'call_tool', arguments: { name: 'send_file_to_user', args: { absPath: imagePath } } });
      expect(sendFile).toHaveBeenCalledWith('peer-session', await fs.realpath(imagePath), undefined);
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

  it('returns delivered artifact markers only on successful sends and documents the optional parameter', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-mcp-'));
    const previewPath = path.join(workingDir, 'preview.png');
    const originalPath = path.join(workingDir, '..', 'original.png');
    await fs.writeFile(previewPath, 'png-bytes');
    const sendFile = vi.fn<WechatBotMcpHostDeps['sendFile']>()
      .mockResolvedValueOnce({ ok: true, messageId: 'media-marker' })
      .mockResolvedValueOnce({ ok: true, messageId: 'media-unmarked' })
      .mockResolvedValueOnce({ ok: false, reason: 'SEND_FAIL' });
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
      const listed = await client.callTool({ name: 'list_tools', arguments: {} });
      expect(JSON.stringify(listed)).toContain('deliveredArtifacts');
      const marked = await client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'send_file_to_user',
          args: { absPath: previewPath, deliveredArtifacts: [originalPath, 'xdt-image://original'] },
        },
      });
      expect(JSON.parse((marked.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        ok: true,
        messageId: 'media-marker',
        deliveredArtifacts: [originalPath, 'xdt-image://original'],
      });
      const unmarked = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'send_file_to_user', args: { absPath: previewPath } },
      });
      expect(JSON.parse((unmarked.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
        ok: true,
        messageId: 'media-unmarked',
      });
      expect(JSON.parse((unmarked.content as Array<{ text: string }>)[0]!.text)).not.toHaveProperty('deliveredArtifacts');
      const failed = await client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'send_file_to_user',
          args: { absPath: previewPath, deliveredArtifacts: [originalPath] },
        },
      });
      expect(failed).toMatchObject({ isError: true });
      expect(JSON.parse((failed.content as Array<{ text: string }>)[0]!.text)).not.toHaveProperty('deliveredArtifacts');
      expect(sendFile).toHaveBeenCalledTimes(3);
    } finally {
      await client.close();
      await server.close();
      await fs.rm(workingDir, { recursive: true, force: true });
    }
  });
});
