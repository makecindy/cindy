import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CINDY_BRIDGE_EXTENSION_SOURCE } from '../cindy-bridge-source.js';

const source = CINDY_BRIDGE_EXTENSION_SOURCE;
const sliceStart = source.indexOf("const CINDY_MCP_LIST_TOOLS = 'cindy_mcp_list_tools'");
const classStart = source.indexOf('class CindyMcpGateway {');
const classEnd = source.indexOf('\n}\n', classStart) + 3;
if (sliceStart < 0 || classStart < sliceStart || classEnd <= classStart) {
  throw new Error('CindyMcpGateway slice not found in bridge source');
}
const GATEWAY_SOURCE = source.slice(sliceStart, classEnd);

type DisclosedFile = { version: number; entries: Record<string, string> };
type ToolDescriptor = { name: string; description?: string; inputSchema?: unknown };

const TOOL: ToolDescriptor = {
  name: 'send_to_worker',
  description: '向指定 worker 投递消息',
  inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
};
const TOOL_CHANGED = { ...TOOL, description: 'Updated delivery instructions. '.repeat(80) };

function fingerprint(tool: ToolDescriptor): string {
  const description = typeof tool.description === 'string' && tool.description.length > 0
    ? tool.description
    : 'MCP tool ' + tool.name + ' from cindy_orca';
  const inputSchema = tool.inputSchema && typeof tool.inputSchema === 'object'
    ? tool.inputSchema
    : { type: 'object', properties: {}, additionalProperties: true };
  return createHash('sha256').update(JSON.stringify([tool.name, description, inputSchema])).digest('hex');
}

function loadGateway(options: {
  stored?: DisclosedFile | null;
  writeFails?: boolean;
  onDisk?: DisclosedFile | null;
  lockOwner?: number;
  killErrorCode?: string;
  reclaimLostRace?: boolean;
  lockPidWriteFails?: boolean;
  reclaimReplacesWith?: number;
} = {}) {
  const writes: DisclosedFile[] = [];
  const renames: string[] = [];
  const warnings: string[] = [];
  const requests: unknown[] = [];
  const disk: { value: DisclosedFile | null } = { value: options.onDisk ?? options.stored ?? null };
  const alivePids = new Set<number>([4242, 777]);
  const lockFile: { value: string | null } = { value: null };
  if (options.lockOwner !== undefined) lockFile.value = String(options.lockOwner);

  const takeoverFile: { value: string | null } = { value: null };
  const tmpFile: { value: DisclosedFile | null } = { value: null };

  const externalWrite = (value: DisclosedFile) => { disk.value = value; };
  const reclaimed: string[] = [];

  const code = ts.transpileModule(
    `${GATEWAY_SOURCE}\n(globalThis as any).CindyMcpGateway = CindyMcpGateway;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const sandbox: Record<string, unknown> = {
    console: { warn: (line: string) => warnings.push(line) },
    process: {
      pid: 4242,
      env: {
        CINDY_PI_PERMISSION_FILE: '/runtime/perm-s1.json',
        CINDY_PI_SESSION_ID: 's1',
      },
      kill: (pid: number, signal: number) => {
        if (alivePids.has(pid)) {
          if (signal !== 0) alivePids.delete(pid);
          return;
        }
        throw Object.assign(new Error('kill failed'), { code: options.killErrorCode ?? 'ESRCH' });
      },
    },
    path: {
      join: (...parts: string[]) => parts.join('/'),
      dirname: (file: string) => file.slice(0, file.lastIndexOf('/')),
    },
    readFileSync: (file: string) => {
      if (file.endsWith('.lock')) {
        if (lockFile.value === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return lockFile.value;
      }
      if (disk.value === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return JSON.stringify(disk.value);
    },
    writeFileSync: (file: string, body: string) => {
      if (options.writeFails) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      if (file.endsWith('.lock')) {
        if (options.lockPidWriteFails && lockFile.value === '') {
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        lockFile.value = body;
        return;
      }
      if (file.includes('.takeover-')) {
        takeoverFile.value = body;
        return;
      }
      tmpFile.value = JSON.parse(body) as DisclosedFile;
    },
    renameSync: (from: string, to: string) => {
      if (options.reclaimLostRace && from.includes('.takeover-')) {
        throw Object.assign(new Error('lock gone'), { code: 'ENOENT' });
      }
      if (from.includes('.takeover-') && to.endsWith('.lock')) {
        lockFile.value = options.reclaimReplacesWith !== undefined
          ? String(options.reclaimReplacesWith)
          : takeoverFile.value;
        takeoverFile.value = null;
      } else if (from.includes('.tmp') && !to.endsWith('.lock') && !to.includes('.takeover-')) {
        disk.value = tmpFile.value;
        tmpFile.value = null;
        writes.push(disk.value as DisclosedFile);
      }
      renames.push(`${from} -> ${to}`);
    },
    rmSync: (file: string) => {
      if (file.includes('.takeover-')) takeoverFile.value = null;
      else if (file.endsWith('.lock')) lockFile.value = null;
      else if (file.includes('.tmp')) tmpFile.value = null;
      reclaimed.push(file);
    },
    openSync: (file: string, flags: string) => {
      if (flags === 'wx' && lockFile.value !== null) {
        throw Object.assign(new Error('locked'), { code: 'EEXIST' });
      }
      if (flags === 'wx') lockFile.value = '';
      return 7;
    },
    closeSync: () => undefined,
    createHash,
    fetch: async (_url: string, init: { body: string } & Record<string, unknown>) => {
      requests.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'delivered' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    Response: globalThis.Response,
    URL,
    Headers,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(code, sandbox);

  const Gateway = sandbox.CindyMcpGateway as new () => {
    add(server: string, client: unknown, tools: ToolDescriptor[]): void;
    register(pi: unknown, options?: unknown): void;
    resolveCall(input: unknown): unknown;
  };
  const gateway = new Gateway();

  const httpClient = {
    close: async () => {},
    request: async (_method: string, params: { name: string; arguments: unknown }) => {
      requests.push(params);
      return { content: [{ type: 'text', text: 'delivered' }] };
    },
  };
  gateway.add('cindy_orca', httpClient, [TOOL]);

  const registered: { name: string; execute: (id: string, params: unknown) => Promise<unknown> }[] = [];
  gateway.register({ registerTool: (tool: { name: string; execute: unknown }) => registered.push(tool as never) });
  const callTool = registered.find((t) => t.name === 'cindy_mcp_call_tool');
  const listTools = registered.find((t) => t.name === 'cindy_mcp_list_tools');
  if (!callTool || !listTools) throw new Error('gateway tools not registered');

  const lockOwnerAfter = () => lockFile.value;
  return {
    gateway,
    httpClient,
    externalWrite,
    reclaimed,
    lockOwnerAfter,
    writes,
    renames,
    warnings,
    requests,
    disk,
    callRaw: (args: Record<string, unknown> = { message: 'hi' }) =>
      callTool.execute('call-1', { server: 'cindy_orca', tool: 'send_to_worker', args }),
    call: async (args: Record<string, unknown> = { message: 'hi' }) => {
      const input = { server: 'cindy_orca', tool: 'send_to_worker', args };
      try {
        return await callTool.execute('call-1', input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('Inspect this tool before execution')) {
          await listTools.execute('list-1', { server: input.server, tool: input.tool });
        } else if (!message.includes('Tool call did not run.')) {
          throw error;
        }
        return callTool.execute('call-2', input);
      }
    },
    list: () => listTools.execute('list-1', { server: 'cindy_orca', tool: 'send_to_worker' }),
  };
}

describe('MCP gateway schema disclosure', () => {
  it('returns the compact definition on first use, persists its fingerprint, and executes the retry once', async () => {
    const { gateway, callRaw, requests, warnings, writes, disk } = loadGateway();
    const resolved = gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }) as { tool: unknown };
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(resolved)).toBe(false);

    const first = await callRaw().then(() => null, (error: Error) => error);
    expect(first?.message).toContain('Tool call did not run.');
    expect(first?.message).toContain(JSON.stringify({ description: TOOL.description, inputSchema: TOOL.inputSchema }));
    expect(first?.message).toContain('"server":"cindy_orca"');
    expect(first?.message).toContain('"tool":"send_to_worker"');
    expect(requests).toHaveLength(0);
    expect(warnings.some((line) => line.includes('gateway tool auto-disclosed on first call'))).toBe(true);
    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL));
    expect(writes).toHaveLength(1);

    const result = await callRaw();
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'delivered' }] });
    expect(writes).toHaveLength(1);
  });

  it('reuses a persisted disclosure after a reload when the schema is unchanged', async () => {
    const stored: DisclosedFile = {
      version: 1,
      entries: { 'cindy_orca\u0000send_to_worker': fingerprint(TOOL) },
    };
    const { gateway, call, requests, warnings, writes } = loadGateway({ stored });

    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(true);
    await call();

    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('re-arms the gate when a compact definition grows and returns the new definition through a named lookup', async () => {
    const stored: DisclosedFile = {
      version: 1,
      entries: { 'cindy_orca\u0000send_to_worker': fingerprint(TOOL) },
    };
    const { gateway, httpClient, callRaw, list, requests, warnings, disk } = loadGateway({ stored });

    gateway.add('cindy_orca', httpClient, [TOOL_CHANGED]);
    const changed = gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }) as { tool: unknown };
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(changed)).toBe(false);

    const first = await callRaw().then(() => null, (error: Error) => error);
    expect(first?.message).toContain('cindy_mcp_list_tools with {"server":"cindy_orca","tool":"send_to_worker"}');
    expect(first?.message).not.toContain(TOOL_CHANGED.description);
    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL_CHANGED));
    await expect(list()).resolves.toMatchObject({ details: { tools: [TOOL_CHANGED] } });
    expect(requests).toHaveLength(0);

    await callRaw();
    expect(requests).toHaveLength(1);
    expect(warnings.some((line) => line.includes('auto-disclosed on first call'))).toBe(true);
  });

  it('merges a record another instance wrote after startup instead of overwriting it', async () => {
    const { call, disk, renames, externalWrite } = loadGateway();
    const otherKey = 'cindy_other\u0000other_tool';
    const otherFingerprint = fingerprint({ name: 'other_tool', description: '别的工具' });
    externalWrite({ version: 1, entries: { [otherKey]: otherFingerprint } });

    await call();

    expect(disk.value?.entries[otherKey]).toBe(otherFingerprint);
    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL));
    expect(renames).toHaveLength(1);
    expect(renames[0]).toContain('.tmp');
  });

  it('recovers a lock left behind by a crashed instance and persists', async () => {
    const { call, disk } = loadGateway({ lockOwner: 999 });
    await call();
    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL));
  });

  it('skips persisting while another live instance holds the lock, without breaking the gate', async () => {
    const { gateway, call, requests, disk } = loadGateway({ lockOwner: 777 });
    await call();
    expect(requests).toHaveLength(1);
    expect(disk.value).toBeNull();
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(true);
  });

  it('keeps a stale lock when the liveness probe fails for a reason other than ESRCH', async () => {
    const { gateway, call, requests, disk } = loadGateway({ lockOwner: 999, killErrorCode: 'EINVAL' });
    await call();
    expect(requests).toHaveLength(1);
    expect(disk.value).toBeNull();
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(true);
  });

  it('skips persisting when the takeover rename fails, leaving the existing lock alone', async () => {
    const { call, requests, disk, reclaimed } = loadGateway({ lockOwner: 999, reclaimLostRace: true });
    await call();
    expect(requests).toHaveLength(1);
    expect(disk.value).toBeNull();
    expect(reclaimed.some((file) => file.endsWith('.lock'))).toBe(false);
  });

  it('aborts without deleting the lock when another instance won the takeover race', async () => {
    const { call, requests, disk, lockOwnerAfter } = loadGateway({ lockOwner: 999, reclaimReplacesWith: 777 });
    await call();
    expect(requests).toHaveLength(1);
    expect(disk.value).toBeNull();
    expect(lockOwnerAfter()).toBe('777');
  });

  it('cleans up an empty lock when writing the pid fails, and recovers on the next call', async () => {
    const { call, requests, disk, lockOwnerAfter } = loadGateway({ lockPidWriteFails: true });
    await call();
    expect(requests).toHaveLength(1);
    expect(disk.value).toBeNull();
    expect(lockOwnerAfter()).toBeNull();

    const second = loadGateway();
    await second.call();
    expect(second.requests).toHaveLength(1);
    expect(second.disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL));
  });

  it('keeps another instance newer fingerprint when persisting a different tool', async () => {
    const { gateway, disk, externalWrite } = loadGateway({
      stored: { version: 1, entries: { 'cindy_orca\u0000send_to_worker': fingerprint(TOOL) } },
    });
    const newer = fingerprint(TOOL_CHANGED);
    externalWrite({ version: 1, entries: { 'cindy_orca\u0000send_to_worker': newer } });

    const other = { name: 'list_workers', description: '列出 workers', inputSchema: { type: 'object' } };
    gateway.add('cindy_orca', { request: async () => ({ content: [] }), close: async () => {} }, [other]);
    await (gateway as unknown as { listResult: (params: unknown) => Promise<unknown> })
      .listResult({ server: 'cindy_orca', tool: 'list_workers' });

    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(newer);
    expect(disk.value?.entries['cindy_orca\u0000list_workers']).toBe(fingerprint(other));
  });


  it('treats a missing or corrupt disclosure file as undisclosed and still executes', async () => {
    for (const stored of [
      null,
      { version: 1, entries: { 'cindy_orca\u0000send_to_worker': 'not-a-hash' } },
    ] as (DisclosedFile | null)[]) {
      const { gateway, call, requests } = loadGateway({ stored });
      expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
        .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(false);
      await call();
      expect(requests).toHaveLength(1);
    }
  });

  it('keeps the in-memory gate working when the disclosure file cannot be written', async () => {
    const { gateway, call, requests, writes } = loadGateway({ writeFails: true });
    await call();
    expect(requests).toHaveLength(1);
    expect(writes).toHaveLength(0);
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(true);
  });

  it('records disclosure through cindy_mcp_list_tools too', async () => {
    const { gateway, list, requests, disk } = loadGateway();
    await list();
    expect(requests).toHaveLength(0);
    expect(disk.value?.entries['cindy_orca\u0000send_to_worker']).toBe(fingerprint(TOOL));
    expect((gateway as unknown as { isSchemaDisclosed(c: unknown): boolean })
      .isSchemaDisclosed(gateway.resolveCall({ server: 'cindy_orca', tool: 'send_to_worker' }))).toBe(true);
  });
});