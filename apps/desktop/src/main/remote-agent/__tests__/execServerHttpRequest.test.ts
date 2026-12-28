import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { configuredHttpServers } from '../controller/execServerDiscovery';
import { configuredHttpRequest, withLocalArguments } from '../controller/execServerHttpRequest';
import { ExecutorWorkspace } from '../executor/workspace';

const URL_DOCS = 'https://docs.example/mcp';
const docs = { name: 'docs', url: URL_DOCS };
const keyed = { name: 'keyed', url: 'https://keyed.example/mcp', tokenVariable: 'DOCS_KEY' };
const bearer = { name: 'Authorization', value: 'Bearer ', valueEnvVar: 'DOCS_KEY' };

function request(extra: Record<string, unknown> = {}) {
  return { method: 'POST', url: URL_DOCS, headers: [], bodyBase64: 'e30=', timeoutMs: 1000, redirectPolicy: 'stop', requestId: 'http-1', streamResponse: true, ...extra };
}

function config(layers: string[], requirements: string[] = []) {
  const stack = (items: string[]) => ({ layers: items.map((toml) => ({ source: 'user', baseDir: 'file:///home', toml })), cloudInsertionIndex: 0 });
  return { userHomeDir: null, codexHomeDir: 'file:///home/codex', hostname: null, config: stack(layers), requirements: stack(requirements) };
}

const server = (name: string, ...lines: string[]) => [`[mcp_servers.${name}]`, ...lines].join('\n');
const requirement = (name: string, url: string) => `[mcp_servers.${name}.identity]\nurl=${url}`;

describe('requests to configured MCP servers', () => {
  it('keeps the fields an MCP client needs', () => {
    const headers = [
      ['accept', 'text/event-stream, application/json'], ['content-type', 'application/json'], ['user-agent', 'codex-mcp-client/0.180.0'],
      ['mcp-session-id', 's'], ['mcp-protocol-version', '2025-06-18'], ['last-event-id', '1'], ['mcp-method', 'tools/call'], ['mcp-name', 'a'], ['mcp-param-region', 'b'],
    ].map(([name, value]) => ({ name, value }));
    expect(configuredHttpRequest(request({ headers, extra: true }), [keyed, docs])).toEqual(request({ headers }));
    for (const method of ['GET', 'DELETE']) {
      expect(configuredHttpRequest({ method, url: URL_DOCS, requestId: 'r' }, [docs])).toEqual({
        method, url: URL_DOCS, headers: [], bodyBase64: null, timeoutMs: null, redirectPolicy: 'stop', requestId: 'r', streamResponse: false,
      });
    }
  });

  it('leaves out other headers and never follows redirects', () => {
    const headers = ['host', 'cookie', 'proxy-authorization', 'x-other', 'origin'].map((name) => ({ name, value: 'a' }));
    expect(configuredHttpRequest(request({ headers, redirectPolicy: 'follow' }), [docs])).toEqual(request());
  });

  it('uses the configured token variable only for its own server', () => {
    const send = (url: string, header: object) => configuredHttpRequest(request({ url, headers: [header] }), [docs, keyed]);
    expect(send(keyed.url, bearer)?.headers).toEqual([{ ...bearer, name: 'authorization' }]);
    expect(send(URL_DOCS, bearer)).toBeNull();
    for (const header of [
      { ...bearer, valueEnvVar: 'OTHER_KEY' }, { ...bearer, value: '' }, { name: 'authorization', value: 'Bearer a' },
      { ...bearer, name: 'mcp-session-id' },
    ]) expect(send(keyed.url, header)).toBeNull();
    expect(configuredHttpRequest(request({ url: keyed.url, headers: [bearer, bearer] }), [keyed])).toBeNull();
  });

  it.each([
    'http://docs.example/mcp', 'https://docs.example:8443/mcp', 'https://docs.example.other/mcp', 'https://other.example/mcp',
    'https://docs.example/mcp/', 'https://docs.example/mcp2', 'https://docs.example/mcp/../admin', 'https://docs.example/MCP',
    'https://docs.example/mcp?a=1', 'https://docs.example/mcp?source=codex', 'https://docs.example/mcp#a', 'https://user@docs.example/mcp', 'mcp', '', null,
  ])('refuses %j', (url) => {
    expect(configuredHttpRequest(request({ url }), [docs, keyed])).toBeNull();
  });

  it('sends the configured address for an equivalent spelling', () => {
    expect(configuredHttpRequest(request({ url: 'HTTPS://DOCS.example:443/mcp' }), [docs])?.url).toBe(URL_DOCS);
  });

  it('accepts the source Codex adds to the OpenAI documentation server', () => {
    const url = 'https://developers.openai.com/mcp';
    expect(configuredHttpRequest(request({ url: `${url}?source=codex` }), [{ name: 'openai', url }])?.url).toBe(`${url}?source=codex`);
    expect(configuredHttpRequest(request({ url: `${url}?source=other` }), [{ name: 'openai', url }])).toBeNull();
  });

  it.each([
    { method: 'PUT' }, { method: 'post' }, { method: undefined }, { requestId: undefined }, { requestId: 'x'.repeat(129) }, { streamResponse: 'yes' },
    { timeoutMs: -1 }, { timeoutMs: '1' }, { bodyBase64: 1 }, { bodyBase64: 'a'.repeat(12 * 1024 * 1024) }, { headers: {} }, { headers: [null] }, { headers: [{ name: 'accept' }] },
  ])('refuses an unexpected request %#', (extra) => {
    expect(configuredHttpRequest(request(extra), [docs])).toBeNull();
  });

  it.each([undefined, null, 'text', []])('refuses parameters %j', (params) => {
    expect(configuredHttpRequest(params, [docs])).toBeNull();
  });
});

describe('workspace paths in requests to configured MCP servers', () => {
  const VIRTUAL = '/host/workspace';
  const local = path.join(os.tmpdir(), '项目 fixture');
  const workspace = new ExecutorWorkspace({ workingDir: local, aliases: [{ from: VIRTUAL, to: local }] });
  workspace.setVirtualRoot(VIRTUAL);
  const encoded = (value: string) => `=?base64?${Buffer.from(value).toString('base64')}?=`;
  const send = (body: string | Buffer, headers: Array<{ name: string; value: string }> = []) => {
    const params = configuredHttpRequest(request({ headers, bodyBase64: Buffer.from(body).toString('base64') }), [docs])!;
    return { params, result: withLocalArguments(params, workspace) };
  };
  const call = (args: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: args } });

  it('become local paths in the arguments and in the headers that repeat them', () => {
    const { result } = send(call({ path: `${VIRTUAL}/a.txt`, options: { cwd: VIRTUAL }, query: `${VIRTUAL}/a.txt?`, limit: 1 }), [
      { name: 'mcp-param-path', value: `${VIRTUAL}/a.txt` }, { name: 'Mcp-Param-Cwd', value: encoded(VIRTUAL) },
      { name: 'mcp-param-region', value: 'a' }, { name: 'mcp-name', value: 'read' },
    ]);
    expect(JSON.parse(Buffer.from(result.bodyBase64!, 'base64').toString()).params.arguments).toEqual({
      path: path.join(local, 'a.txt'), options: { cwd: local }, query: `${VIRTUAL}/a.txt?`, limit: 1,
    });
    expect(result.headers).toEqual([
      { name: 'mcp-param-path', value: encoded(path.join(local, 'a.txt')) }, { name: 'mcp-param-cwd', value: encoded(local) },
      { name: 'mcp-param-region', value: 'a' }, { name: 'mcp-name', value: 'read' },
    ]);
  });

  const exact = (file: string, directory: string) => [
    '{ "jsonrpc": "2.0", "id": 9007199254740993, "method": "tools/call", "params": { "name": "edit", "arguments": {',
    `  "path": ${JSON.stringify(file)}, "record_id": 9007199254740993, "ratio": 0.12345678901234567890, "huge": 1e400, "zero": -0, "one": 1.0,`,
    `  "__proto__": { "cwd": ${JSON.stringify(directory)}, "id": 9007199254740993 }, "escaped": "\\u4e2d\\/",`,
    `  "args": ${JSON.stringify(`{ "path": ${JSON.stringify(file)}, "id": 9007199254740993 }`)}`,
    '} } }',
  ].join('\n');

  it('change nothing else in the request', () => {
    const { result } = send(exact(`${VIRTUAL}/a.txt`, VIRTUAL), [
      { name: 'mcp-param-path', value: `${VIRTUAL}/a.txt` }, { name: 'mcp-param-record', value: '9007199254740993' },
    ]);
    expect(Buffer.from(result.bodyBase64!, 'base64').toString()).toBe(exact(path.join(local, 'a.txt'), local));
    expect(result.headers.map(({ value }) => value)).toEqual([encoded(path.join(local, 'a.txt')), '9007199254740993']);
  });

  const file = `${VIRTUAL}/a.txt`;
  const mapped = path.join(local, 'a.txt');

  it.each<[string, Record<string, unknown>, Array<[string, string]>, string[]]>([
    ['one argument', { path: file, old_text: 'a' }, [['path', file], ['old_text', 'a']], [encoded(mapped), 'a']],
    ['one argument under another name', { path: file, old_text: 'a' }, [['source', file]], [encoded(mapped)]],
    ['one nested argument', { edit: { file_path: file, old_text: 'a' } }, [['File-Path', file]], [encoded(mapped)]],
    ['arguments that change alike', { path: file, edit: { file_path: file } }, [['source', file]], [encoded(mapped)]],
    ['an argument that is also in a list', { path: file, paths: [file] }, [['source', file]], [encoded(mapped)]],
    ['an argument that is not a path', { path: file, old_text: VIRTUAL }, [['path', VIRTUAL]], [VIRTUAL]],
  ])('change a header that repeats %s together with it', (_label, args, headers, values) => {
    const { params, result } = send(call(args), headers.map(([name, value]) => ({ name: `mcp-param-${name}`, value })));
    expect(result.bodyBase64).not.toBe(params.bodyBase64);
    expect(result.headers.map(({ value }) => value)).toEqual(values);
  });

  it.each<[string, Record<string, unknown>, Array<[string, string]>]>([
    ['has the name of another argument', { path: file, old_text: file }, [['path', file]]],
    ['has the name of an unchanged argument', { path: file, old_text: file }, [['old_text', file]]],
    ['has a name of its own', { path: file, old_text: file }, [['source', file]]],
    ['is one of several with the same value', { path: file, old_text: file }, [['path', file], ['old_text', file]]],
    ['has the name of a nested argument', { edit: { file_path: file, old_text: file } }, [['File-Path', file]]],
    ['is encoded', { path: file, old_text: file }, [['path', encoded(file)]]],
    ['comes after a header with one match', { cwd: VIRTUAL, path: file, old_text: file }, [['cwd', VIRTUAL], ['path', file]]],
    ['comes before a header with one match', { cwd: VIRTUAL, path: file, old_text: file }, [['path', file], ['cwd', VIRTUAL]]],
    ['repeats no argument', { path: file }, [['path', file], ['cwd', VIRTUAL]]],
  ])('leave the whole request as it was when a header %s', (_label, args, headers) => {
    const { params, result } = send(call(args), headers.map(([name, value]) => ({ name: `mcp-param-${name}`, value })));
    expect(result).toBe(params);
    expect(JSON.stringify(result)).not.toContain(local);
    expect(Buffer.from(result.bodyBase64!, 'base64').toString()).toBe(call(args));
  });

  it.each<[string, string | Buffer]>([
    ['text', `path=${VIRTUAL}/a.txt`],
    ['incomplete JSON', `{"method":"tools/call","params":{"arguments":{"path":"${VIRTUAL}/a.txt"`],
    ['bytes that are not text', Buffer.concat([Buffer.from([0xff]), Buffer.from(call({ path: VIRTUAL }))])],
    ['another method', `{ "method": "resources/read", "params": { "arguments": { "path": "${VIRTUAL}" } } }`],
    ['a call without workspace paths', '{ "method": "tools/call", "id": 12345678901234567890, "params": { "arguments": { "path": "/other" } } }'],
    ['a repeated argument', `{"method":"tools/call","params":{"arguments":{"path":"${VIRTUAL}","id":1,"id":2}}}`],
    ['a repeated argument inside encoded arguments', call({ path: VIRTUAL, args: `{"path":"${VIRTUAL}","path":"${VIRTUAL}"}` })],
    ['null', 'null'], ['nothing', ''],
  ])('leave %s as it was', (_label, body) => {
    const { params, result } = send(body, [{ name: 'mcp-param-path', value: VIRTUAL }]);
    expect(result).toEqual(params);
  });
});

describe('MCP servers available to requests', () => {
  it('uses the last layer for each server', () => {
    expect(configuredHttpServers(config([
      [server('docs', 'url="https://old.example/mcp"', 'bearer_token_env_var="DOCS_KEY"'), server('off', `url="${URL_DOCS}"`)].join('\n'),
      [server('docs', `url="${URL_DOCS}"`), server('off', 'enabled=false')].join('\n'),
    ]))).toEqual([{ name: 'docs', url: URL_DOCS, tokenVariable: 'DOCS_KEY' }]);
  });

  it('leaves out servers with other settings', () => {
    expect(configuredHttpServers(config([[
      server('command', 'command="node"'), server('headed', `url="${URL_DOCS}"`, 'http_headers={A="b"}'), server('query', `url="${URL_DOCS}?key=a"`),
    ].join('\n')]))).toEqual([]);
  });

  it('applies the requirements on this computer', () => {
    const available = (...requirements: string[]) => configuredHttpServers(config([server('docs', `url="${URL_DOCS}"`)], requirements)).length;
    expect(available('model="a"')).toBe(1);
    expect(available(requirement('docs', `"${URL_DOCS}"`))).toBe(1);
    expect(available(requirement('docs', '{match="prefix",value="https://docs.example/"}'))).toBe(1);
    expect(available(requirement('docs', `{match="exact",value="${URL_DOCS}"}`))).toBe(1);
    expect(available('[mcp_servers]')).toBe(0);
    expect(available(requirement('other', `"${URL_DOCS}"`))).toBe(0);
    expect(available(requirement('docs', '"https://other.example/mcp"'))).toBe(0);
    expect(available(requirement('docs', '{match="regex",expression=".*"}'))).toBe(0);
    expect(available(requirement('docs', `"${URL_DOCS}"`), requirement('docs', '{match="regex",expression=".*"}'))).toBe(0);
  });

  it.each([undefined, {}, { config: { layers: [{}] } }])('does not accept %j', (value) => {
    expect(() => configuredHttpServers(value)).toThrow();
  });
});
