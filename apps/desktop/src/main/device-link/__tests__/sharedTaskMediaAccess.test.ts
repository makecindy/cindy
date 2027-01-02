import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureUserDataDir } from '../../userDataPath.js';
const deps = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn(), realpath: vi.fn(), stat: vi.fn(), query: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ query: deps.query }) }));
vi.mock('node:fs/promises', () => ({ realpath: deps.realpath, stat: deps.stat }));
vi.mock('../../cindy-media/ledger.js', () => ({ sessionCanRead: deps.read }));
vi.mock('../../localDb/sessionFsSnapshot.js', () => ({ getSessionFsSnapshot: deps.session }));
import { assertSharedTaskMedia as assertMedia } from '../sharedTaskMediaAccess.js';
import { referencePath } from '../sharedTaskFileReferences.js';
import type { SharedTaskPeerCapture } from '../sharedTaskDispatch.js';
const assertSharedTaskMedia = (url: string, peer: SharedTaskPeerCapture) =>
  assertMedia(url, peer, value => value === 'cindy-media://blobs/hash.png' ? { hash: 'hash' } : null);
let current = true;
const markdownPath = (file: string) => file.split(path.sep).join('/');
const capture: SharedTaskPeerCapture = {
  author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'm', accountId: 'u', displayName: 'Guest' },
  isCurrent: () => current, authorize: () => current,
};
beforeEach(() => {
  vi.resetAllMocks(); current = true;
  configureUserDataDir(path.resolve('profile'));
  deps.realpath.mockImplementation(async (value: string) => path.resolve(value));
  deps.session.mockResolvedValue({ workingDir: path.resolve('workspace'), remoteHostId: null });
  deps.query.mockResolvedValue([]);
});
describe('shared task media access', () => {
  it.each(['user', 'assistant', 'tool_use', 'tool_result'])('expires %s file references at the clear boundary and accepts new delivery', async (role) => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
        CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, tool_use_id TEXT, rewind_at INTEGER, created_at INTEGER);
        INSERT INTO sessions VALUES ('task', NULL);`);
      deps.query.mockImplementation(async (sql: string, params: unknown[]) => db.prepare(sql).all(...params));
      const file = path.resolve('deliveries/report.pdf');
      const url = 'xdt-file://local?path=' + encodeURIComponent(file);
      const insert = db.prepare('INSERT INTO messages (session_id, role, content, tool_use_id, created_at) VALUES (?, ?, ?, ?, ?)');
      const deliver = (time: number) => {
        if (role === 'tool_use' || role === 'tool_result') {
          insert.run('task', 'tool_use', JSON.stringify(role === 'tool_use'
            ? { toolName: 'Write', input: { file_path: file, content: 'report' } }
            : { toolName: 'mcp:reports:generate', input: {} }), 'run-' + time, time);
          insert.run('task', 'tool_result', JSON.stringify(role === 'tool_result' ? { xdt_media_produced: [url] } : 'File written'), 'run-' + time, time);
        } else insert.run('task', role, JSON.stringify(url), null, time);
      };
      deliver(100);
      await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
      db.exec("UPDATE sessions SET cleared_at = 100 WHERE id = 'task'");
      await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
      deliver(101);
      await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    } finally { db.close(); }
  });
  it.each(['tool_use', 'tool_result'])('rejects a fresh %s reference paired with a cleared tool row', async (role) => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
        CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, tool_use_id TEXT, rewind_at INTEGER, created_at INTEGER);
        INSERT INTO sessions VALUES ('task', 100);`);
      deps.query.mockImplementation(async (sql: string, params: unknown[]) => db.prepare(sql).all(...params));
      const file = path.resolve('deliveries/report.pdf');
      const url = 'xdt-file://local?path=' + encodeURIComponent(file);
      const insert = db.prepare("INSERT INTO messages (session_id, role, content, tool_use_id, created_at) VALUES ('task', ?, ?, 'run', ?)");
      insert.run('tool_use', JSON.stringify(role === 'tool_use'
        ? { toolName: 'Write', input: { file_path: file, content: 'report' } }
        : { toolName: 'mcp:reports:generate', input: {} }), role === 'tool_use' ? 101 : 100);
      insert.run('tool_result', JSON.stringify(role === 'tool_result' ? { xdt_media_produced: [url] } : 'File written'), role === 'tool_result' ? 101 : 100);
      await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
      db.exec('UPDATE messages SET created_at = 101');
      await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    } finally { db.close(); }
  });
  it.each(['assistant', 'user'])('reads an outside file linked by the %s in this task', async (role) => {
    const file = path.resolve('deliveries/report final.pdf');
    deps.query.mockResolvedValue([{ rowid: 1, role, content: JSON.stringify({ text: `[report](<${markdownPath(file)}>)` }), agentMeta: null }]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture))
      .resolves.toEqual({ file });
  });
  it('reads owner attachments outside the workdir without authorizing their siblings', async () => {
    const file = path.resolve('uploads/report.pdf');
    deps.query.mockResolvedValue([{ rowid: 1, role: 'user', content: JSON.stringify({ files: [{ path: file }] }), agentMeta: null }]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).resolves.toEqual({ file });
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file + '.secret'), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each(['assistant', 'user', 'guest'])('recognizes bare file links in %s prose with the same author boundary', async (author) => {
    const file = path.resolve(path.parse(process.cwd()).root, 'synthetic-deliveries', 'report.pdf');
    deps.query.mockResolvedValue([{ rowid: 1, role: author === 'guest' ? 'user' : author,
      content: JSON.stringify(`Saved at ${markdownPath(file)}:42.`),
      agentMeta: author === 'guest' ? JSON.stringify({ sharedTaskAuthor: { memberId: 'm' } }) : null }]);
    const access = assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture);
    if (author === 'guest') await expect(access).rejects.toThrow('PERMISSION_DENIED');
    else await expect(access).resolves.toEqual({ file });
  });
  it.each(['fenced', 'link-label', 'reference-label', 'partial-token'])('does not extract bare-path authorization from %s text', async (kind) => {
    const file = path.resolve(path.parse(process.cwd()).root, 'synthetic-deliveries', 'report.pdf');
    const local = markdownPath(file);
    const content = kind === 'fenced' ? '```\nSaved at ' + local + '\n```'
      : kind === 'link-label' ? `[${local}](https://example.com)`
      : kind === 'reference-label' ? `[${local}][site]\n\n[site]: https://example.com`
      : `Saved at ${local}_backup`;
    deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(content) }]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('does not treat a guest message as authority for outside files', async () => {
    const file = path.resolve('other/private.pdf');
    deps.query.mockResolvedValue([{ rowid: 1, role: 'user', content: JSON.stringify({ text: `[file](<${markdownPath(file)}>)` }), agentMeta: JSON.stringify({ sharedTaskAuthor: { memberId: 'm' } }) }]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('reads host-materialized guest attachments but not a JSON-looking guest message', async () => {
    const file = path.resolve('profile/cc-agent/images/task/report%20final.pdf');
    const content = { files: [{ path: file }] };
    const row = { rowid: 1, role: 'user', agentMeta: JSON.stringify({ sharedTaskAuthor: { memberId: 'm' } }) };
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    deps.query.mockResolvedValueOnce([{ ...row, content: JSON.stringify(content) }]);
    await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    deps.query.mockResolvedValue([{ ...row, content: JSON.stringify(JSON.stringify(content)) }]);
    await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each([
    ['a guest message', { sharedTaskAuthor: { memberId: 'm' } }],
    ['a plugin page message', { sourcePlugin: { pluginId: 'mcp-app:demo', name: 'Demo' } }],
  ])('accepts attachments of %s only from the storage of this task', async (_kind, meta) => {
    const read = (file: string) => {
      deps.query.mockResolvedValue([{ rowid: 1, role: 'user', content: JSON.stringify({ text: file, files: [{ path: file }] }), agentMeta: JSON.stringify(meta) }]);
      return assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture);
    };
    const upload = path.resolve('profile/cc-agent/images/task/report.pdf');
    const blob = path.resolve('profile/cindy-media/blobs/aa', 'a'.repeat(64) + '.png');
    for (const name of ['other/report.pdf', 'profile/cc-agent/images/other-task/report.pdf', 'other/' + path.basename(blob)]) {
      await expect(read(path.resolve(name)), name).rejects.toThrow('PERMISSION_DENIED');
    }
    await expect(read(upload)).resolves.toEqual({ file: upload });
    deps.read.mockResolvedValue(false);
    await expect(read(blob)).rejects.toThrow('PERMISSION_DENIED');
    deps.read.mockResolvedValue(true);
    await expect(read(blob)).resolves.toEqual({ file: blob });
  });
  it('rechecks membership after reading outside-file provenance', async () => {
    const file = path.resolve('deliveries/report.pdf');
    deps.query.mockImplementation(async () => { current = false; return [{ rowid: 1, role: 'assistant', content: JSON.stringify(`[report](<${markdownPath(file)}>)`) }]; });
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each(['inline', 'reference', 'encoded', 'audio', 'sandbox', 'sandbox-slashes'])('recognizes an exact outside-file reference in %s form', async (kind) => {
    const file = path.resolve('deliveries/report (final).pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file).replace(/\(/g, '%28').replace(/\)/g, '%29');
    const content = kind === 'inline' ? '`' + file + '`'
      : kind === 'reference' ? `[report][r]\n\n[r]: <${markdownPath(file)}>`
      : kind === 'encoded' ? `[report](<${pathToFileURL(file).href}>)`
      : kind.startsWith('sandbox') ? `[report](<sandbox:${kind === 'sandbox-slashes' ? '///' : '/'}${markdownPath(file)}>)`
      : url;
    deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(content) }]);
    await expect(assertSharedTaskMedia(kind === 'audio' ? url.replace('xdt-file:', 'xdt-audio:') : url, capture)).resolves.toEqual({ file });
  });
  it.each(['fenced', 'unused-definition', 'prefix', 'remote-host', 'sandbox-relative'])('rejects %s text that does not deliver this local file', async (kind) => {
    const file = path.resolve('deliveries/report.pdf');
    const content = kind === 'fenced' ? '```md\n[report](<' + markdownPath(file) + '>)\n```'
      : kind === 'unused-definition' ? `[r]: <${markdownPath(file)}>`
      : kind === 'remote-host' ? `[report](xdt-file://local?path=${encodeURIComponent(file)}&remoteHostId=ssh)`
      : kind === 'sandbox-relative' ? '[report](sandbox:../deliveries/report.pdf)'
      : `[report](<${markdownPath(file)}.secret>)`;
    deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(content) }]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('reads a generated file only after its matching tool completes successfully', async () => {
    const file = path.resolve('deliveries/report.pdf');
    const row = { rowid: 1, role: 'tool_use', toolUseId: 'write-1', content: JSON.stringify({ toolName: 'Write', input: { file_path: file, content: 'report' } }) };
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    for (const result of [null, '<tool_use_error>Permission denied</tool_use_error>', { ok: false }, 'File written']) {
      deps.query.mockResolvedValueOnce([row]).mockResolvedValueOnce(result === null ? [] : [{ content: JSON.stringify(result) }]);
      if (result === 'File written') await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
      else await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
    }
  });
  describe.each(['command', 'mcp'])('%s output candidates', (source) => {
    it.each(['written', 'unchanged', 'later-write', 'directory', 'stat-error', 'missing-time', 'revoked'])('checks output file evidence: %s', async (kind) => {
      const file = path.join(path.parse(process.cwd()).root, 'deliveries', 'private.pdf');
      const row = { rowid: 1, role: 'tool_use', toolUseId: 'copy-1', createdAt: 100,
        content: JSON.stringify(source === 'command'
          ? { toolName: 'Bash', input: { command: `cp -n /work/source.txt "${markdownPath(file)}"` } }
          : { toolName: 'mcp:reports:generate', input: { outPath: file } }) };
      deps.query.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ content: JSON.stringify(''), createdAt: kind === 'missing-time' ? null : 200 }]);
      deps.stat.mockImplementation(async () => {
        if (kind === 'stat-error') throw new Error('ENOENT');
        if (kind === 'revoked') current = false;
        return { isFile: () => kind !== 'directory', mtimeMs: kind === 'unchanged' ? 99 : kind === 'later-write' ? 201 : 150 };
      });
      const access = assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture);
      if (kind === 'written') await expect(access).resolves.toEqual({ file });
      else await expect(access).rejects.toThrow('PERMISSION_DENIED');
    });
  });
  it.each(['ok', 'structured-error', 'text-error', 'missing-use', 'missing-id', 'revoked'])('checks direct tool-result provenance: %s', async (kind) => {
    const file = path.resolve('deliveries/report.pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    const content = { xdt_media_produced: [url], ...(kind === 'structured-error' ? { ok: false, error: 'failed to open ' + url }
      : kind === 'text-error' ? { message: 'Error: failed to open ' + url } : {}) };
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: kind === 'missing-id' ? null : 'run-1', content: JSON.stringify(content) }]);
    deps.query.mockImplementationOnce(async () => {
      if (kind === 'revoked') current = false;
      return kind === 'missing-use' ? [] : [{ content: JSON.stringify({ toolName: 'mcp:reports:generate', input: {} }) }];
    });
    if (kind === 'ok') await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    else await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.stat).not.toHaveBeenCalled();
    if (kind !== 'missing-id') {
      expect(deps.query.mock.calls[1][0]).toContain('rewind_at IS NULL AND tool_use_id = ? AND rowid < ?');
      expect(deps.query.mock.calls[1][1]).toEqual(['task', 'run-1', 2]);
    }
  });
  it.each([
    { status: { ok: true }, allowed: true },
    { status: { success: true, stderr: 'warning: optional feature unavailable', errors: [] }, allowed: true },
    { status: { exitCode: 0, stdout: 'completed with 0 errors' }, allowed: true },
    { status: { isError: true }, allowed: false },
    { status: { is_error: true }, allowed: false },
    { status: { ok: false }, allowed: false },
    { status: { success: false }, allowed: false },
    { status: { status: 'failed' }, allowed: false },
    { status: { exitCode: 2 }, allowed: false },
    { status: { error: 'generation unavailable' }, allowed: false },
  ])('uses actual MCP failure signals for delivery: $status', async ({ status, allowed }) => {
    const file = path.resolve('deliveries/error-report.pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    const result = { ok: true, result: { ...status, xdt_media_produced: [url] } };
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'generate-1', content: JSON.stringify(result) }])
      .mockResolvedValueOnce([{ content: JSON.stringify({ toolName: 'mcp:reports:generate', input: {} }) }]);
    const access = assertSharedTaskMedia(url, capture);
    if (allowed) await expect(access).resolves.toEqual({ file });
    else await expect(access).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each([
    { result: 'completed with 0 errors', allowed: true },
    { result: { exitCode: 0, stdout: 'error count: 0', stderr: 'warning' }, allowed: true },
    { result: '<tool_use_error>operation stopped</tool_use_error>', allowed: false },
    { result: 'Error: operation stopped', allowed: false },
    { result: { exitCode: 1, stdout: 'done' }, allowed: false },
  ])('uses actual command failure signals before checking output evidence: $result', async ({ result, allowed }) => {
    const file = path.join(path.parse(process.cwd()).root, 'deliveries', 'error-report.pdf');
    deps.query.mockResolvedValueOnce([{ rowid: 1, role: 'tool_use', toolUseId: 'copy-1', createdAt: 100,
      content: JSON.stringify({ toolName: 'Bash', input: { command: `cp /work/source.txt "${markdownPath(file)}"` } }) }])
      .mockResolvedValueOnce([{ content: JSON.stringify(result), createdAt: 200 }]);
    deps.stat.mockResolvedValue({ isFile: () => true, mtimeMs: 150 });
    const access = assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture);
    if (allowed) await expect(access).resolves.toEqual({ file });
    else await expect(access).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each(['mcp:cindy:deliver_files', 'mcp:other:deliver_files', 'Bash'])('requires the paired Cindy tool to authorize delivery via %s', async toolName => {
    const file = path.resolve('deliveries/report.pdf');
    const url = 'xdt-file://local/?path=' + encodeURIComponent(file);
    const content = JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] });
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'u', content }])
      .mockResolvedValueOnce([{ content: JSON.stringify({ toolName, input: {} }) }]);
    const access = assertSharedTaskMedia(url, capture);
    if (toolName === 'mcp:cindy:deliver_files') await expect(access).resolves.toEqual({ file });
    else await expect(access).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each(['mcp:cindy:ghost_call', 'mcp:other:ghost_call', 'Bash'])('authorizes plugin saved-file receipts only via the paired Cindy ghost_call (%s)', async toolName => {
    const file = path.resolve('downloads/attachment.pdf');
    const url = 'xdt-file://local/?path=' + encodeURIComponent(file);
    const content = JSON.stringify({ ok: true, xdt_saved_files: [{ url }] });
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'u', content }])
      .mockResolvedValueOnce([{ content: JSON.stringify({ toolName, input: {} }) }]);
    const access = assertSharedTaskMedia(url, capture);
    if (toolName === 'mcp:cindy:ghost_call') await expect(access).resolves.toEqual({ file });
    else await expect(access).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each([
    ['private result', { botPrivateReply: true }, null],
    ['failed attempt result', { failedSamplingAttempt: true }, null],
    ['subagent result', { parentToolUseId: 'toolu_parent' }, null],
    ['subagent call', null, { parentToolUseId: 'toolu_parent' }],
    ['claude subagent call', null, { parentUuid: 'toolu_parent' }],
  ])('does not authorize delivery receipts from a %s', async (_label, resultMeta, useMeta) => {
    const file = path.resolve('deliveries/private.pdf');
    const url = 'xdt-file://local/?path=' + encodeURIComponent(file);
    const content = JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] });
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'u', content, agentMeta: resultMeta && JSON.stringify(resultMeta) }])
      .mockResolvedValueOnce([{ content: JSON.stringify({ toolName: 'mcp:cindy:deliver_files', input: {} }), agentMeta: useMeta && JSON.stringify(useMeta) }]);
    await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('authorizes saved-file receipts when the tool_use stores a bare ghost_call name plus mcpToolName', async () => {
    const file = path.resolve('downloads/bare.pdf');
    const url = 'xdt-file://local/?path=' + encodeURIComponent(file);
    const content = JSON.stringify({ ok: true, xdt_saved_files: [{ url }] });
    deps.query.mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'u', content }])
      .mockResolvedValueOnce([{ content: JSON.stringify({ toolName: 'ghost_call', mcpToolName: 'mcp:cindy:ghost_call', input: {} }) }]);
    await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
  });
  it.each(['tool_use', 'tool_result'])('checks wrapped tool failures through the %s authorization route', async (role) => {
    const file = path.resolve('deliveries/report.pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    const tool = { toolName: 'mcp:reports:generate', input: role === 'tool_use' ? { outPath: file } : {} };
    deps.stat.mockResolvedValue({ isFile: () => true, mtimeMs: 150 });
    for (const success of [false, true]) {
      const result = { ok: true, result: { ok: success, xdt_media_produced: [url] } };
      deps.query.mockResolvedValueOnce([{ rowid: role === 'tool_use' ? 1 : 2, role, toolUseId: 'generate-1', createdAt: 100, content: JSON.stringify(role === 'tool_use' ? tool : result) }])
        .mockResolvedValueOnce([{ content: JSON.stringify(role === 'tool_use' ? result : tool), createdAt: 200 }]);
      const access = assertSharedTaskMedia(url, capture);
      if (success) await expect(access).resolves.toEqual({ file });
      else await expect(access).rejects.toThrow('PERMISSION_DENIED');
    }
  });
  it.each([
    { toolName: 'Read', input: { file_path: 'workspace/guest.txt' } },
    { toolName: 'Grep', input: { pattern: 'xdt-file', path: 'workspace' } },
    { toolName: 'WebFetch', input: { url: 'https://example.com' } },
    { toolName: 'Bash', input: { command: 'cat workspace/guest.txt' } },
    { toolName: 'mcp:reports:read', input: {} },
  ])('does not authorize links echoed by $toolName', async (tool) => {
    const file = path.resolve('other/private.pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    const results: unknown[] = [url];
    if (tool.toolName !== 'mcp:reports:read') results.push({ xdt_media_produced: [url] });
    for (const result of results) {
      deps.query.mockReset().mockResolvedValue([])
        .mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'read-1', content: JSON.stringify(result) }])
        .mockResolvedValueOnce([{ content: JSON.stringify(tool) }]);
      await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
    }
  });
  it('accepts explicit model-file deliveries without granting unrelated payload links', async () => {
    const file = path.resolve('deliveries/model.glb');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    const other = path.resolve('other/private.pdf');
    const content = { ok: true, result: { _xdt_model_files: [{ url, name: 'model' }], text: 'xdt-file://local?path=' + encodeURIComponent(other) } };
    const row = { rowid: 2, role: 'tool_result', toolUseId: 'generate-1', content: JSON.stringify(content) };
    deps.query.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ content: JSON.stringify({ toolName: 'mcp:models:generate', input: {} }) }]);
    await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    deps.query.mockResolvedValue([row]);
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(other), capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('does not cache file grants and scopes the history query to live messages in the current task', async () => {
    const file = path.resolve('deliveries/report.pdf');
    const url = 'xdt-file://local?path=' + encodeURIComponent(file);
    deps.query.mockResolvedValueOnce([{ rowid: 1, role: 'assistant', content: JSON.stringify(`[report](<${markdownPath(file)}>)`) }]).mockResolvedValueOnce([]);
    await expect(assertSharedTaskMedia(url, capture)).resolves.toEqual({ file });
    await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.query.mock.calls[0][0]).toContain('session_id = ? AND rewind_at IS NULL');
    expect(deps.query.mock.calls[0][1][0]).toBe('task');
  });
  it('allows legacy generated media only when its complete URL occurs in host-authored task history', async () => {
    const url = 'xdt-video://art/clip.mp4';
    deps.query.mockResolvedValue([{ content: JSON.stringify({ text: '[video](' + url + ')' }) }]);
    await assertSharedTaskMedia(url, capture);
    expect(deps.query.mock.calls[0][0]).toContain("role IN ('assistant', 'tool_use', 'tool_result')");
    expect(deps.query.mock.calls[0][1]).toEqual(['task', url]);
    deps.query.mockResolvedValue([{ content: url + '.other' }]);
    await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
    deps.query.mockResolvedValue([]);
    await expect(assertSharedTaskMedia(url, capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('requires task provenance even for a known managed blob', async () => {
    deps.read.mockResolvedValue(false);
    await expect(assertSharedTaskMedia('cindy-media://blobs/hash.png', capture)).rejects.toThrow('PERMISSION_DENIED');
    deps.read.mockResolvedValue(true);
    await assertSharedTaskMedia('cindy-media://blobs/hash.png', capture);
    expect(deps.read).toHaveBeenLastCalledWith('hash', 'task');
  });
  it('rechecks membership after asynchronous ledger reads', async () => {
    deps.read.mockImplementation(async () => { current = false; return true; });
    await expect(assertSharedTaskMedia('cindy-media://blobs/hash.png', capture)).rejects.toThrow('PERMISSION_DENIED');
  });
  it('permits task workdir media but rejects siblings and symlink escapes', async () => {
    const url = (file: string) => 'xdt-file://local?path=' + encodeURIComponent(path.resolve(file));
    await assertSharedTaskMedia(url('workspace/art.png'), capture);
    await expect(assertSharedTaskMedia(url('other/private.png'), capture)).rejects.toThrow();
    deps.realpath.mockImplementation(async (file: string) => file.endsWith('link.png') ? path.resolve('other/private.png') : path.resolve(file));
    await expect(assertSharedTaskMedia(url('workspace/link.png'), capture)).rejects.toThrow();
  });
  it('requires exact SSH task and host provenance before materialization', async () => {
    deps.session.mockResolvedValue({ workingDir: '/work', remoteHostId: 'ssh' });
    const url = 'xdt-file://local?path=/work/a.png&sessionId=task&remoteHostId=ssh&workdir=/work';
    await assertSharedTaskMedia(url, capture);
    await expect(assertSharedTaskMedia(url.replace('sessionId=task', 'sessionId=other'), capture)).rejects.toThrow();
    await expect(assertSharedTaskMedia('xdt-file://local?path=/work/a.png', capture)).rejects.toThrow();
    expect(deps.realpath).not.toHaveBeenCalled();
  });
  it('keeps legacy task image history scoped to its actual session', async () => {
    await assertSharedTaskMedia('xdt-image://task/photo.png', capture);
    await expect(assertSharedTaskMedia('xdt-image://other/photo.png', capture)).rejects.toThrow();
  });
  it('resolves percent-encoded bare local image paths on ENOENT for workdir and referenced outside files', async () => {
    const encodedOutside = path.resolve('Application%20Support/CindyGlobal/preview.png');
    const decodedOutside = path.resolve('Application Support/CindyGlobal/preview.png');
    deps.realpath.mockImplementation(async (value: string) => {
      const resolved = path.resolve(value);
      if (resolved === encodedOutside) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return resolved;
    });
    deps.query.mockResolvedValue([
      { rowid: 1, role: 'assistant', content: JSON.stringify(`![preview](${markdownPath(encodedOutside)})`), agentMeta: null },
    ]);
    await expect(
      assertSharedTaskMedia(`xdt-file://local?path=${encodeURIComponent(encodedOutside)}`, capture),
    ).resolves.toEqual({ file: decodedOutside });

    const spaceRoot = path.resolve('My Project');
    deps.session.mockResolvedValue({ workingDir: spaceRoot, remoteHostId: null });
    const encodedInside = path.resolve('My%20Project/out.png');
    const decodedInside = path.resolve('My Project/out.png');
    deps.realpath.mockImplementation(async (value: string) => {
      const resolved = path.resolve(value);
      if (resolved === encodedInside) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return resolved;
    });
    await expect(
      assertSharedTaskMedia(`xdt-file://local?path=${encodeURIComponent(encodedInside)}`, capture),
    ).resolves.toEqual({ file: decodedInside });
    expect(deps.realpath).toHaveBeenCalledWith(decodedInside);
  });
  it('normalizes hostless Windows drive xdt-file URLs without loosening traversal, UNC, remoteHostId, escapes, or POSIX paths', () => {
    const winWorkdir = 'G:\\workspace';
    expect(referencePath('xdt-file:///C:/deliveries/report.pdf', winWorkdir, path.win32))
      .toBe('C:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:///c:/deliveries/report.pdf', winWorkdir, path.win32))
      .toBe('c:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:///C:/deliveries/report%20%E4%B8%AD%E6%96%87%231.pdf', winWorkdir, path.win32))
      .toBe('C:\\deliveries\\report 中文#1.pdf');
    expect(referencePath('xdt-file:///C:/deliveries/report#1.pdf', winWorkdir, path.win32))
      .toBe('C:\\deliveries\\report#1.pdf');
    expect(referencePath('xdt-file:///C:/deliveries/../secret.pdf', winWorkdir, path.win32)).toBeNull();
    expect(referencePath('xdt-file:///C:/deliveries/..%2Fsecret.pdf', winWorkdir, path.win32)).toBeNull();
    expect(referencePath('xdt-file:///C:/deliveries/..%5Csecret.pdf', winWorkdir, path.win32)).toBeNull();
    expect(referencePath('xdt-file:///C:/deliveries/report100%.pdf', winWorkdir, path.win32)).toBeNull();
    expect(referencePath('xdt-file:///C:/deliveries/report.pdf?remoteHostId=ssh', winWorkdir, path.win32)).toBeNull();
    expect(referencePath('xdt-file:////server/share/report.pdf', winWorkdir, path.win32))
      .not.toBe('C:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:////C:/deliveries/report.pdf', winWorkdir, path.win32))
      .not.toBe('C:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:///%2FC:/deliveries/report.pdf', winWorkdir, path.win32))
      .not.toBe('C:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:///D:/deliveries/report.pdf', winWorkdir, path.win32))
      .toBe('D:\\deliveries\\report.pdf');
    expect(referencePath('xdt-file:///Users/me/report.pdf', '/workspace', path.posix))
      .toBe('/Users/me/report.pdf');
    expect(referencePath('xdt-file:///C:/deliveries/report.pdf', '/workspace', path.posix)).toBeNull();
    if (process.platform !== 'win32') {
      expect(referencePath('file:///Users/me/report.pdf', '/workspace', path.posix))
        .toBe('/Users/me/report.pdf');
    }
  });
  it.each(['assistant', 'deliver_files'])('authorizes exact outside files referenced via hostless xdt-file:/// URL in %s', async (source) => {
    const file = path.resolve('deliveries/report 中文#1.pdf');
    const hostless = pathToFileURL(file).href.replace(/^file:/, 'xdt-file:');
    if (source === 'assistant') {
      deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(`[report](${hostless})`), agentMeta: null }]);
    } else {
      deps.query
        .mockResolvedValueOnce([{ rowid: 2, role: 'tool_result', toolUseId: 'u', content: JSON.stringify({ ok: true, xdt_delivered_files: [{ url: hostless }] }), agentMeta: null }])
        .mockResolvedValueOnce([{ content: JSON.stringify({ toolName: 'mcp:cindy:deliver_files', input: {} }), agentMeta: null }]);
    }
    await expect(assertSharedTaskMedia('xdt-file://local?path=' + encodeURIComponent(file), capture)).resolves.toEqual({ file });
  });
  it.runIf(process.platform === 'win32')('authorizes only the exact Windows drive file for xdt-file:///C:/... and denies unreferenced, traversal, UNC, other-drive, and remoteHostId requests', async () => {
    const file = 'C:\\deliveries\\report 中文#1.pdf';
    const requestUrl = (target: string) => 'xdt-file://local?path=' + encodeURIComponent(target);
    for (const ref of [
      'xdt-file:///C:/deliveries/report%20%E4%B8%AD%E6%96%87%231.pdf',
      'xdt-file:///c:/deliveries/report%20%E4%B8%AD%E6%96%87%231.pdf',
      'xdt-file:///C:/deliveries/report%20%E4%B8%AD%E6%96%87#1.pdf',
    ]) {
      deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(`[report](${ref})`), agentMeta: null }]);
      await expect(assertSharedTaskMedia(requestUrl(file), capture), ref).resolves.toEqual({ file });
    }
    deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify('[report](xdt-file:///C:/deliveries/report.pdf)'), agentMeta: null }]);
    await expect(assertSharedTaskMedia(requestUrl('C:\\deliveries\\report.pdf'), capture))
      .resolves.toEqual({ file: 'C:\\deliveries\\report.pdf' });
    for (const deniedTarget of [
      'C:\\deliveries\\other.pdf',
      'C:\\deliveries\\..\\secret.pdf',
      '\\\\server\\share\\deliveries\\report.pdf',
      '//server/share/deliveries/report.pdf',
      'D:\\deliveries\\report.pdf',
    ]) {
      await expect(assertSharedTaskMedia(requestUrl(deniedTarget), capture), deniedTarget).rejects.toThrow('PERMISSION_DENIED');
    }
    for (const deniedRef of [
      'xdt-file:///C:/deliveries/../secret.pdf',
      'xdt-file:///C:/deliveries/..%2Fsecret.pdf',
      'xdt-file:////server/share/secret.pdf',
      'xdt-file:////C:/secret.pdf',
      'xdt-file:///%2FC:/secret.pdf',
      'xdt-file:///C:/secret.pdf?remoteHostId=ssh',
    ]) {
      deps.query.mockResolvedValue([{ rowid: 1, role: 'assistant', content: JSON.stringify(`[secret](${deniedRef})`), agentMeta: null }]);
      await expect(assertSharedTaskMedia(requestUrl('C:\\secret.pdf'), capture), deniedRef).rejects.toThrow('PERMISSION_DENIED');
    }
  });
});
