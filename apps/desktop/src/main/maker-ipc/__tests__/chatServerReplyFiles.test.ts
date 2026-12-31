import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { linkSync, truncateSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const scope = vi.hoisted(() => ({ snapshot: null as unknown, row: {} as Record<string, unknown>, reply: null as { content: string } | null }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => scope.snapshot }));
import { finalizeInlineAttachmentLinks, mergeChatReplyAttachments, ReplyFileUnavailable, trimGroupReplyText } from '../chatServerReplyAttachments.js';
import { messages } from '../../localDb/schema.js';
import { prepareChatReplyFiles, readReplyFile } from '../chatServerReplyFiles.js';

describe('group reply file delivery', () => {
  let root: string, work: string, pdf: string;
  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chat-reply-files-')));
    work = path.join(root, 'task'); await fs.mkdir(work);
    pdf = path.join(work, 'report 中文.pdf');
    await fs.writeFile(path.join(root, 'private.pdf'), 'private');
  });
  beforeEach(async () => {
    await fs.writeFile(pdf, '%PDF-1.4\nreport');
    scope.row = { workingDir: work, remoteHostId: null, status: 'active', clearedAt: null };
    scope.reply = null;
    scope.snapshot = { client: { drizzle: { select: () => ({ from: (table: unknown) => ({ where: () => ({ limit: async () => table === messages ? (scope.reply ? [scope.reply] : []) : [{ ...scope.row }] }) }) }) } } };
  });
  afterAll(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('attaches originals in the group execution only when uploads, anchors and workspace match', async () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE sessions(id TEXT, working_dir TEXT, remote_host_id TEXT, status TEXT, cleared_at INTEGER)");
      db.exec("CREATE TABLE messages(session_id TEXT, role TEXT, client_id TEXT, tool_use_id TEXT, created_at INTEGER, content TEXT, agent_meta TEXT, rewind_at INTEGER)");
      db.prepare("INSERT INTO sessions VALUES ('lane', ?, NULL, 'active', NULL)").run(work);
      const add = db.prepare("INSERT INTO messages VALUES ('lane', ?, ?, 'tool', ?, ?, NULL, NULL)");
      const url = 'xdt-file://local/?path=' + encodeURIComponent(pdf);
      add.run('user', 'q', 1, 'start');
      add.run('tool_use', 'u', 2, JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }));
      add.run('tool_result', 'r', 3, JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }));
      add.run('assistant', 'a', 4, 'done');
      scope.snapshot = { client: { drizzle: drizzle(db) } };
      const prepare = (allow: boolean, input = 'q', original = work) =>
        prepareChatReplyFiles('done', 'lane', () => {}, undefined, allow, original, { input, reply: 'a' });
      const result = await prepare(true);
      expect(result.text).toBe('done');
      expect(result.attachments).toHaveLength(1);
      expect((await result.attachments[0]!.readBytes!()).toString()).toContain('report');
      expect((await prepare(false)).attachments).toHaveLength(0);
      expect((await prepare(true, 'other')).attachments).toHaveLength(0);
      expect((await prepare(true, 'q', root)).attachments).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('delivers explicit PDF links once with their bytes and removes local links from the body', async () => {
    const url = pathToFileURL(pdf).href.replace(/^file:/, 'xdt-file:');
    const result = await prepareChatReplyFiles(`[报告](${url}) and [再次](${url})`, 'lane', () => {});
    expect(result.text).toBe('报告 and 再次');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({ name: path.basename(pdf), mimeType: 'application/pdf', path: null, url: null });
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('%PDF-1.4\nreport');
  });

  it('keeps relative image lookup inside the original canonical directory', async () => {
    const prepare = (url: string, original = work) =>
      prepareChatReplyFiles('![picture](' + url + ')', 'lane', () => {}, undefined, true, original);
    await expect(prepare('pic.png', root)).resolves.toMatchObject({ attachments: [], unavailableFiles: 1 });
    await expect(prepare('../TASK/pic.png')).resolves.toMatchObject({ attachments: [], omittedFiles: 1 });
    await expect(prepare('https://example.test/pic.png')).resolves.toEqual({ text: '![picture](https://example.test/pic.png)', attachments: [] });
    await fs.writeFile(path.join(work, 'pic.png'), 'not an image');
    const prepared = await prepare('./pic.png');
    await expect(prepared.attachments[0]!.readBytes!()).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
  });

  it('distinguishes a late missing file from a revoked execution', async () => {
    let revoked = false;
    const result = await prepareChatReplyFiles(`[report](${pathToFileURL(pdf).href})`, 'lane', () => {
      if (revoked) throw new Error('STALE_EXECUTOR');
    }, undefined, true);
    await fs.unlink(pdf);
    await expect(result.attachments[0]!.readBytes!()).rejects.toBeInstanceOf(ReplyFileUnavailable);
    revoked = true;
    await expect(result.attachments[0]!.readBytes!()).rejects.toThrow('STALE_EXECUTOR');
  });

  it('omits a file removed during collection or emptied just before opening', async () => {
    const markdown = `[report](${pathToFileURL(pdf).href})`;
    const prepared = await prepareChatReplyFiles(markdown, 'lane', () => {}, undefined, true);
    const open = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await fs.truncate(pdf);
      return open(...args);
    });
    try { await expect(prepared.attachments[0]!.readBytes!()).rejects.toBeInstanceOf(ReplyFileUnavailable); }
    finally { openSpy.mockRestore(); }
    await fs.writeFile(pdf, 'report');
    const original = fs.realpath.bind(fs);
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async source => {
      if (source === pdf) await fs.unlink(pdf);
      return original(source);
    });
    try {
      expect(await prepareChatReplyFiles(markdown, 'lane', () => {}, undefined, true))
        .toMatchObject({ text: 'report', attachments: [], unavailableFiles: 1 });
    } finally { realpathSpy.mockRestore(); }
  });

  it.each(['truncate', 'unlink'])('omits a file changed during the bounded read (%s)', async mode => {
    let checks = 0;
    await expect(readReplyFile(pdf, work, () => {
      if (++checks === 2) {
        if (mode === 'truncate') truncateSync(pdf);
        else unlinkSync(pdf);
      }
    })).rejects.toBeInstanceOf(ReplyFileUnavailable);
  });

  it.each(['root lookup', 'file lookup', 'descriptor check'])('preserves transient realpath errors during %s', async phase => {
    const error = Object.assign(new Error('temporary I/O failure'), { code: 'EIO', syscall: 'realpath' });
    const realpath = fs.realpath.bind(fs);
    const target = phase === 'root lookup' ? work : pdf;
    let remaining = phase === 'descriptor check' ? 2 : 1;
    const spy = vi.spyOn(fs, 'realpath').mockImplementation(async source => {
      if (source === target && --remaining === 0) throw error;
      return realpath(source);
    });
    try {
      const prepare = () => prepareChatReplyFiles(`[report](${pathToFileURL(pdf).href})`, 'lane', () => {});
      const read = () => readReplyFile(pdf, work, () => {});
      await expect(phase === 'descriptor check' ? read() : prepare()).rejects.toBe(error);
    } finally { spy.mockRestore(); }
  });

  it('omits a missing child when its parent has become an ordinary file', async () => {
    const parent = path.join(work, 'former-folder');
    await fs.mkdir(parent);
    const child = path.join(parent, 'note.txt');
    await fs.writeFile(child, 'note');
    const markdown = `[note](${pathToFileURL(child).href})`;
    const prepare = () => prepareChatReplyFiles(markdown, 'lane', () => {}, undefined, true);
    const pending = await prepare();
    await fs.unlink(child);
    await fs.rmdir(parent);
    await fs.writeFile(parent, 'replacement');
    await expect(pending.attachments[0]!.readBytes!()).rejects.toBeInstanceOf(ReplyFileUnavailable);
    expect(await prepare()).toMatchObject({ text: 'note', attachments: [], unavailableFiles: 1 });
  });

  it('supports angle-bracket paths, relative and reference links without consuming images or examples', async () => {
    const body = `[报告](<${pdf}>)\n[再次][r]\n\n[r]: <${pdf}>\n\n\`[example](./x.pdf)\`\n![picture](./x.png)\n[web](https://example.test/r.pdf)`;
    const result = await prepareChatReplyFiles(body, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect(result.text).not.toContain(pdf);
    expect(result.text).toContain('`[example](./x.pdf)`');
    expect(result.text).toContain('![picture](./x.png)');
    expect(result.text).toContain('[web](https://example.test/r.pdf)');
    const relative = await prepareChatReplyFiles('[报告](<./report 中文.pdf>)', 'lane', () => {});
    expect((await relative.attachments[0]!.readBytes!()).length).toBeGreaterThan(0);
    const escaped = await prepareChatReplyFiles(`[报告](&lt;${pdf}&gt;)`, 'lane', () => {});
    expect(escaped.text).toBe('报告');
    expect((await escaped.attachments[0]!.readBytes!()).toString()).toBe('%PDF-1.4\nreport');
  });

  it.each(['inline', 'reference', 'shared-reference'])('delivers a file with an image label (%s)', async mode => {
    const image = mode === 'inline' ? '![preview](./preview.png)' : '![preview][image]';
    const target = mode === 'shared-reference' ? 'image' : 'report';
    const body = mode === 'inline' ? `[${image}](<${pdf}>)`
      : `[${image}][${target}]\n\n[report]: <${pdf}>\n[image]: <${mode === 'shared-reference' ? pdf : './preview.png'}>`;
    const result = await prepareChatReplyFiles(body, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    expect(result.text).toContain(image);
    expect(result.text).not.toContain(`[${image}]`);
    if (mode === 'shared-reference') expect(result.text).toContain(`[image]: <${pdf}>`);
  });

  it.each(['file', 'xdt-file', 'xdt-query'].flatMap(scheme => ['100% done.pdf', 'encoded%20.pdf'].map(name => [scheme, name])))('preserves literal or once-encoded percent paths: %s %s', async (scheme, name) => {
    const file = path.join(work, name);
    await fs.writeFile(file, 'percent report');
    const direct = `${scheme}://${file.startsWith('/') ? '' : '/'}${file.replaceAll('\\', '/')}`;
    const encoded = pathToFileURL(file).href.replace(/^file:/, `${scheme}:`);
    const result = await prepareChatReplyFiles(`[file](<${scheme === 'xdt-query' ? `xdt-file://local?path=${encodeURIComponent(file)}` : name.startsWith('100') ? direct : encoded}>)`, 'lane', () => {});
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('percent report');
  });

  it.each(['final report 中文.pdf', 'encoded%20.pdf', '100% done.pdf'])('decodes relative file hrefs once or preserves malformed percents: %s', async name => {
    const dir = path.join(work, 'reports');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), 'relative report');
    const href = `reports/${name.startsWith('100') ? name : encodeURIComponent(name)}`;
    const result = await prepareChatReplyFiles(`[report](<${href}>)`, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('relative report');
  });

  it.each(['reports%2Ffinal.pdf', 'reports%5Cfinal.pdf', 'reports/%2e%2e/report.pdf', '%68ttps%3A%2F%2Fexample.test/a.pdf', '%2F%2Fserver/a.pdf', 'reports/%00.pdf'])('skips path syntax introduced by href decoding: %s', async href => {
    await expect(prepareChatReplyFiles(`[report](${href})`, 'lane', () => {})).resolves.toMatchObject({
      text: 'report', attachments: [], unavailableFiles: 1,
    });
  });

  it.each(['final report 中文.pdf', 'encoded%20.pdf', '100% done.pdf'])('decodes sandbox paths once or preserves malformed percents: %s', async name => {
    const file = path.join(work, name);
    await fs.writeFile(file, 'sandbox report');
    const href = `sandbox:/${work.replaceAll('\\', '/')}/${name.startsWith('100') ? name : encodeURIComponent(name)}`;
    const result = await prepareChatReplyFiles(`[report](<${href}>)`, 'lane', () => {});
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('sandbox report');
  });

  it.each(['reports%2Ffinal.pdf', 'reports%5Cfinal.pdf', '%2e%2e/private.pdf', '%00.pdf'])('skips encoded sandbox path syntax: %s', async suffix => {
    const href = `sandbox:/${work.replaceAll('\\', '/')}/${suffix}`;
    await expect(prepareChatReplyFiles(`[report](${href})`, 'lane', () => {})).resolves.toMatchObject({
      text: 'report', attachments: [], unavailableFiles: 1,
    });
  });

  it('checks directory case aliases against the real filesystem and task root', async () => {
    const alias = path.join(root, 'TASK');
    let sameDirectory = false;
    try { sameDirectory = (await fs.stat(alias)).ino === (await fs.stat(work)).ino; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const target = path.join(alias, path.basename(pdf));
    if (sameDirectory) {
      const result = await prepareChatReplyFiles(`[report](<${target}>) [again](<${pdf}>)`, 'lane', () => {});
      expect(result.attachments).toHaveLength(1);
      expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    } else {
      await fs.mkdir(alias);
      try {
        await fs.writeFile(target, 'outside');
        await expect(prepareChatReplyFiles(`[report](<${target}>)`, 'lane', () => {})).resolves.toMatchObject({
          text: 'report', attachments: [], omittedFiles: 1,
        });
      } finally { await fs.rm(alias, { recursive: true }); }
    }
  });

  it('leaves ordinary relative navigation targets unchanged without file authority', async () => {
    scope.snapshot = null;
    const text = '[help](about) [guide][nav]\n\n[nav]: getting-started';
    expect(await prepareChatReplyFiles(text, 'lane', () => {})).toEqual({ text, attachments: [] });
  });

  it.each(['image', 'reference', 'image-reference'])('recovers escaped file targets with %s labels', async mode => {
    const image = '![preview](./preview.png)';
    const body = mode === 'image' ? `[${image}](&lt;${pdf}&gt;)`
      : `[${mode === 'reference' ? 'report' : image}][r]\n\n[r]: &lt;${pdf}&gt;`;
    const result = await prepareChatReplyFiles(body, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    expect(result.text.trim()).toBe(mode === 'reference' ? 'report' : image);
  });

  it('does not recover escaped targets in code or HTML examples', async () => {
    const text = '`[report](&lt;missing file.pdf&gt;)`\n\n```md\n[r]: &lt;missing file.pdf&gt;\n```\n\n<div>\n[report](&lt;missing file.pdf&gt;)\n</div>';
    scope.snapshot = null;
    expect(await prepareChatReplyFiles(text, 'lane', () => {})).toEqual({ text, attachments: [] });
  });

  it('deduplicates accepted symlink targets before the file limit, retaining the first link', async () => {
    const aliases: string[] = [];
    const links: string[] = [];
    try {
      for (let i = 0; i < 24; i++) {
        const alias = path.join(work, `same-report-${i}.pdf`);
        await fs.symlink(process.platform === 'win32' ? work : pdf, alias,
          process.platform === 'win32' ? 'junction' : 'file');
        links.push(alias);
        aliases.push(process.platform === 'win32' ? path.join(alias, path.basename(pdf)) : alias);
      }
      const body = [...aliases, pdf].map(source => `[report](<${source}>)`).join(' ');
      const result = await prepareChatReplyFiles(body, 'lane', () => {});
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0]!.name).toBe(path.basename(aliases[0]!));
      expect((await result.attachments[0]!.readBytes!()).toString()).toBe('%PDF-1.4\nreport');
    } finally { for (const link of links) await fs.unlink(link); }
  });

  it('deduplicates real filesystem identities before applying the count limit', async () => {
    const source = path.join(work, 'CaseReport.pdf');
    await fs.writeFile(source, 'case report');
    const names = Array.from({ length: 32 }, (_, mask) => [...'casereport'].map((c, i) => mask & (1 << i) ? c.toUpperCase() : c).join('') + '.pdf');
    let insensitive = false;
    try { insensitive = (await fs.stat(path.join(work, names[0]!))).ino === (await fs.stat(source)).ino; } catch { }
    if (!insensitive) for (const name of names.slice(0, 2)) await fs.writeFile(path.join(work, name), 'case report');
    const refs = insensitive ? names : names.slice(0, 2);
    const result = await prepareChatReplyFiles(refs.map(name => `[report](${name})`).join(' '), 'lane', () => {});
    expect(result.attachments).toHaveLength(insensitive ? 1 : 2);
    for (const attachment of result.attachments) expect((await attachment.readBytes!()).toString()).toBe('case report');
  });

  it.each(['    ', '\t'])('never delivers an indented persisted code example (%j)', async indent => {
    scope.reply = { content: JSON.stringify({ text: `${indent}[example](<${pdf}>)` }) };
    const text = `[example](<${pdf}>)`;
    expect(await prepareChatReplyFiles(text, 'lane', () => {}, 'reply-client')).toEqual({ text, attachments: [] });
  });

  it('retains file positions relative to the body passed to image preparation', async () => {
    const image = '![chart](cindy-media://blobs/' + 'a'.repeat(64) + '.png)';
    const body = `[report](&lt;${pdf}&gt;) ${image} [data][r]\n\n[r]: <./ordered.json>`;
    await fs.writeFile(path.join(work, 'ordered.json'), '{}');
    const result = await prepareChatReplyFiles(body, 'lane', () => {});
    expect(result.attachments.map(a => a.sourceOffset)).toEqual([0, result.text.indexOf('data')]);
    expect(result.text.indexOf(image)).toBeGreaterThan(result.attachments[0]!.sourceOffset!);
    expect(result.text.indexOf(image)).toBeLessThan(result.attachments[1]!.sourceOffset!);
  });

  it('preserves persisted Markdown for an empty SDK result without changing ordinary text replies', async () => {
    scope.reply = { content: JSON.stringify({ text: `[报告][r]\n\n[r]: <${pdf}>` }) };
    const result = await prepareChatReplyFiles(`[报告][r] [r]: <${pdf}>`, 'lane', () => {}, 'reply-client');
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('%PDF-1.4\nreport');
    expect(result.text.trim()).toBe('报告');
    scope.reply = { content: JSON.stringify({ text: 'First\nSecond' }) };
    expect(await prepareChatReplyFiles('First Second', 'lane', () => {}, 'reply-client')).toEqual({ text: 'First Second', attachments: [] });
  });

  it.each(['pdf', 'html', 'md', 'json'])('delivers bare relative %s links through the production parser', async ext => {
    await fs.mkdir(path.join(work, 'documents'), { recursive: true });
    const name = `documents/报告.${ext}`;
    await fs.writeFile(path.join(work, name), 'report bytes');
    const result = await prepareChatReplyFiles(`[报告](${name})`, 'lane', () => {});
    expect(result.text).toBe('报告');
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('report bytes');
  });

  it.each(['local/', 'open'])('accepts canonical xdt-file %s query paths', async host => {
    const result = await prepareChatReplyFiles(`[报告](xdt-file://${host}?path=${encodeURIComponent(pdf)})`, 'lane', () => {});
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
  });

  it('accepts sandbox absolute paths within the task', async () => {
    const result = await prepareChatReplyFiles(`[报告](<sandbox:/${pdf.replaceAll('\\', '/')}>)`, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
  });

  it('accepts canonical paths when the task workdir is an alias and deduplicates spellings', async () => {
    const alias = path.join(root, 'alias');
    await fs.symlink(work, alias, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      scope.row.workingDir = alias;
      const result = await prepareChatReplyFiles(`[real](<${pdf}>) [alias](<${path.join(alias, path.basename(pdf))}>)`, 'lane', () => {});
      expect(result.attachments).toHaveLength(1);
      expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    } finally { await fs.unlink(alias); }
  });

  it('keeps remote protocols and anchors out of local file delivery', async () => {
    scope.snapshot = null;
    const text = '[anchor](#report) [mail](mailto:a@example.test) [media](cindy-media://blobs/a) [web](https://example.test/report.pdf)';
    expect(await prepareChatReplyFiles(text, 'lane', () => {})).toEqual({ text, attachments: [] });
  });

  it('skips remote xdt-file metadata even when its path exists locally', async () => {
    const url = `xdt-file://local/?path=${encodeURIComponent(pdf)}&remoteHostId=other-host`;
    await expect(prepareChatReplyFiles(`[report](${url})`, 'lane', () => {})).resolves.toMatchObject({
      text: 'report', attachments: [], unavailableFiles: 1,
    });
  });

  it('handles escaped relative links while skipping traversal and missing files', async () => {
    const result = await prepareChatReplyFiles('[report](&lt;report 中文.pdf&gt;)', 'lane', () => {});
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    await expect(prepareChatReplyFiles('[private](documents/../../private.pdf)', 'lane', () => {})).resolves.toMatchObject({
      text: 'private', attachments: [], omittedFiles: 1,
    });
    await expect(prepareChatReplyFiles('[missing](documents/missing.pdf)', 'lane', () => {})).resolves.toMatchObject({
      text: 'missing', attachments: [], unavailableFiles: 1,
    });
  });

  it('does not access session scope for ordinary text, remote links, fenced examples or images', async () => {
    scope.snapshot = null;
    const text = '```md\n[example](./x.pdf)\n```\n![img](cindy-media://blobs/example.png)\n[web](https://example.test)';
    expect(await prepareChatReplyFiles(text, 'lane', () => { throw new Error('unexpected'); })).toEqual({ text, attachments: [] });
  });

  it('unlinks local file links without touching DB or disk when uploads are disabled', async () => {
    scope.snapshot = null;
    const realpath = vi.spyOn(fs, 'realpath');
    const lstat = vi.spyOn(fs, 'lstat');
    const open = vi.spyOn(fs, 'open');
    try {
      const result = await prepareChatReplyFiles(
        `See [report](<${pdf}>) and [code](src/app.ts#L10) and ![pic](chart.png)`,
        'lane',
        () => {},
        undefined,
        false,
        null,
      );
      expect(result).toEqual({
        text: 'See report and code and ![pic](chart.png)',
        attachments: [],
        relativeImageUrls: ['chart.png'],
      });
      expect(realpath).not.toHaveBeenCalled();
      expect(lstat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { realpath.mockRestore(); lstat.mockRestore(); open.mockRestore(); }
  });

  it.each(['../private.pdf', 'file://server/private.pdf', 'file://server/100% done.pdf', 'file://user:secret@localhost/100% done.pdf', '//server/private.pdf'])('skips an out-of-scope or network file %s', async url => {
    const result = await prepareChatReplyFiles(`[file](<${url}>)`, 'lane', () => {});
    expect(result.text).toBe('file');
    expect(result.attachments).toEqual([]);
    expect((result.omittedFiles ?? 0) + (result.unavailableFiles ?? 0)).toBe(1);
  });

  it.each(['relative', 'absolute', 'reference', 'link-only'] as const)('omits an outside file without inspecting it (%s)', async kind => {
    const outside = path.join(root, 'private.pdf');
    const target = kind === 'absolute' ? pathToFileURL(outside).href : '../private.pdf';
    const text = kind === 'reference' ? `Done. [handoff][file]\n\n[file]: ${target}`
      : `${kind === 'link-only' ? '' : 'Done. '}[handoff](${target})`;
    const realpath = vi.spyOn(fs, 'realpath');
    const lstat = vi.spyOn(fs, 'lstat');
    const open = vi.spyOn(fs, 'open');
    try {
      const result = await prepareChatReplyFiles(text, 'lane', () => {}, undefined, true);
      expect(result).toMatchObject({ omittedFiles: 1, attachments: [] });
      expect(result.text.trim()).toBe(kind === 'link-only' ? 'handoff' : 'Done. handoff');
      expect(realpath.mock.calls.map(args => args[0])).toEqual([work]);
      expect(lstat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { realpath.mockRestore(); lstat.mockRestore(); open.mockRestore(); }
  });

  it.each(['file://server/private.pdf', 'xdt-file://local?path=/private.pdf&remoteHostId=other', '../%2e%2e/private.pdf'])
    ('skips invalid or remote file syntax as unavailable without touching disk: %s', async target => {
      await expect(prepareChatReplyFiles(`[file](${target})`, 'lane', () => {}, undefined, true)).resolves.toMatchObject({
        text: 'file', attachments: [], unavailableFiles: 1,
      });
    });

  it('skips a symlink escaping the task without reading its bytes', async () => {
    const link = path.join(work, 'escape');
    await fs.symlink(root, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const result = await prepareChatReplyFiles('[file](./escape/private.pdf)', 'lane', () => {}, undefined, true);
      expect(result).toMatchObject({ text: 'file', attachments: [], omittedFiles: 1 });
    } finally { await fs.unlink(link); }
  });

  it('skips an in-task hard link to an outside file without reading its bytes', async () => {
    const link = path.join(work, 'hard-link.pdf');
    await fs.link(path.join(root, 'private.pdf'), link);
    try {
      const result = await prepareChatReplyFiles('[file](./hard-link.pdf)', 'lane', () => {}, undefined, true);
      expect(result).toMatchObject({ text: 'file', attachments: [], unavailableFiles: 1 });
    } finally { await fs.unlink(link); }
  });

  it('refuses a new hard link created after the descriptor checks', async () => {
    const alias = path.join(root, 'during-read.pdf');
    let checks = 0;
    try {
      await expect(readReplyFile(pdf, work, () => {
        if (++checks === 2) linkSync(pdf, alias);
      })).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
    } finally { await fs.rm(alias, { force: true }); }
  });

  it.each([':42', ':42:3', ':42-50', '#L42', '#L42-L50'])('unlinks code reference links %s silently while delivering real PDF attachments', async suffix => {
    const source = path.join(work, 'source.ts');
    await fs.writeFile(source, 'export const answer = 42;');
    const result = await prepareChatReplyFiles(`[source](source.ts${suffix}) [again](./source.ts) [abs](${pathToFileURL(source).href}) [PDF](<${pdf}>)`, 'lane', () => {});
    expect(result.text).toBe('source again abs PDF');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.name).toBe(path.basename(pdf));
    expect((await result.attachments[0]!.readBytes!()).toString()).toContain('%PDF');
    expect(result.omittedFiles).toBeUndefined();
    expect(result.unavailableFiles).toBeUndefined();
  });

  it('still delivers code files when explicitly linked with xdt-file://', async () => {
    const source = path.join(work, 'script.ts');
    await fs.writeFile(source, 'export const ok = true;');
    const xdtUrl = pathToFileURL(source).href.replace(/^file:/, 'xdt-file:');
    const result = await prepareChatReplyFiles(`[script.ts](${xdtUrl})`, 'lane', () => {});
    expect(result.text).toBe('script.ts');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.name).toBe('script.ts');
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('export const ok = true;');
  });

  it('preserves literal line-like filenames in encoded file URLs and explicit query paths', async () => {
    const source = path.join(work, 'report#L42');
    await fs.writeFile(source, 'literal filename');
    const result = await prepareChatReplyFiles(`[file](${pathToFileURL(source).href}) [query](xdt-file://local/?path=${encodeURIComponent(source)})`, 'lane', () => {});
    expect(result.attachments).toHaveLength(1);
    expect((await result.attachments[0]!.readBytes!()).toString()).toBe('literal filename');
  });

  it.each([{ remoteHostId: 'ssh-host' }, { status: 'deleted' }, { workingDir: null }])('skips attachments without failing when a task has no local authority %j', async change => {
    Object.assign(scope.row, change);
    await expect(prepareChatReplyFiles('[file](./report.pdf)', 'lane', () => {})).resolves.toMatchObject({
      text: 'file', attachments: [], unavailableFiles: 1,
    });
  });

  it('rechecks ownership, task clearing and the execution after preparation', async () => {
    let valid = true;
    const result = await prepareChatReplyFiles(`[file](<${pdf}>)`, 'lane', () => { if (!valid) throw new Error('STALE_EXECUTOR'); });
    scope.row.clearedAt = 1;
    await expect(result.attachments[0]!.readBytes!()).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
    scope.row.clearedAt = null;
    valid = false;
    await expect(result.attachments[0]!.readBytes!()).rejects.toThrow('STALE_EXECUTOR');
    valid = true; scope.snapshot = null;
    await expect(result.attachments[0]!.readBytes!()).rejects.toThrow('OWNER_CHANGED');
  });

  it('refuses changed bytes on retry instead of uploading a second version under the same reply', async () => {
    const result = await prepareChatReplyFiles(`[file](<${pdf}>)`, 'lane', () => {});
    const first = await result.attachments[0]!.readBytes!();
    expect(await result.attachments[0]!.readBytes!()).toEqual(first);
    await fs.writeFile(pdf, '%PDF-1.4\nchanged');
    await expect(result.attachments[0]!.readBytes!()).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
  });

  it('caps too many files at 20 while refusing empty files and directories in readReplyFile', async () => {
    for (let i = 0; i < 21; i++) await fs.writeFile(path.join(work, `batch-${i}.pdf`), `%PDF-${i}`);
    const text = Array.from({ length: 21 }, (_, i) => `[file](./batch-${i}.pdf)`).join('\n');
    const result = await prepareChatReplyFiles(text, 'lane', () => {});
    expect(result.attachments).toHaveLength(20);
    expect(result.unavailableFiles).toBe(1);
    await fs.writeFile(pdf, '');
    await expect(readReplyFile(pdf, work, () => {})).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
    await expect(readReplyFile(work, root, () => {})).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
  });

  it('builds inline attachment placeholders for uploaded files and finalizes them to cindy-attachment links', async () => {
    const logFile = path.join(work, 'report.md');
    const codeFile = path.join(work, 'app.ts');
    await fs.writeFile(logFile, '# report');
    await fs.writeFile(codeFile, 'export const ok = true;');
    const source = [
      '| 项 | 结果 |',
      '| --- | --- |',
      `| 报告 | [查看](<${pdf}>) |`,
      `| 再次 | [重复](<${pdf}>) |`,
      `| 日志 | [完整验收记录](./report.md) |`,
      `| 代码 | [app.ts](./app.ts) |`,
      `| 越界 | [私密](../private.pdf) |`,
    ].join('\n');
    const result = await prepareChatReplyFiles(source, 'lane', () => {});
    expect(result.text).not.toContain('cindy-reply-ref://');
    expect(result.inlineLinkedText).toBeDefined();
    expect(result.attachments).toHaveLength(2);
    const pdfRef = result.attachments[0]!.inlineRefKeys?.[0];
    const logRef = result.attachments[1]!.inlineRefKeys?.[0];
    expect(pdfRef).toBeTruthy();
    expect(logRef).toBeTruthy();

    const finalized = finalizeInlineAttachmentLinks(
      result.inlineLinkedText!,
      new Map([[pdfRef!, '60000000-0000-4000-8000-000000000001']]),
    );
    expect(finalized).toBe([
      '| 项 | 结果 |',
      '| --- | --- |',
      '| 报告 | [查看](cindy-attachment://60000000-0000-4000-8000-000000000001) |',
      '| 再次 | [重复](cindy-attachment://60000000-0000-4000-8000-000000000001) |',
      '| 日志 | 完整验收记录 |',
      '| 代码 | app.ts |',
      '| 越界 | 私密 |',
    ].join('\n'));
    expect(finalizeInlineAttachmentLinks(result.inlineLinkedText!, new Map())).toBe(result.text);
  });

  it('preserves inline ref keys when a linked file merges with an embedded image and trims dangling links', async () => {
    const result = await prepareChatReplyFiles(`[查看](<${pdf}>)`, 'lane', () => {});
    const realPdf = await fs.realpath(pdf);
    const merged = mergeChatReplyAttachments(
      [{ id: 'img', name: 'shot.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/a.png', path: null, sourcePaths: [realPdf] }],
      result.attachments,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.inlineRefKeys).toEqual(result.attachments[0]!.inlineRefKeys);
    const clipped = trimGroupReplyText('前缀 [查看](cindy-attachment://60000000-0000-4000-8000-000000000001)', 32);
    expect(clipped).toBe('前缀 查看');
  });

  it('does not stall preparing an oversized reply with an unclosed markdown bracket', async () => {
    const line = '2026-12-18 10:34:08,541 | INFO | func=createPlan | https://example.com/a_b | ok';
    const text = '[' + Array.from({ length: 1_600 }, (_, index) => `${line}_${index}`).join('\n');
    const started = process.threadCpuUsage();
    const result = await prepareChatReplyFiles(text, 'lane', () => {});
    const cpu = process.threadCpuUsage(started);
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(3_000);
    expect(result).toEqual({ text, attachments: [] });
  });
});
