import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { exportBetaHistory } from '../betaHistory.js';
import { createBetterSqliteDatabase } from '../betterSqliteFactory.js';
import { runMigrationReplay } from '../migrationRunner.js';
import { loadSqliteVec } from './sqliteVecTestUtils.js';

let root: string;
let template: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cindy-beta-history-'));
  template = path.join(root, 'template.db');
  const db = createBetterSqliteDatabase(template);
  try {
    loadSqliteVec(db);
    runMigrationReplay(db, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
    db.pragma('journal_mode=WAL');
  } finally {
    db.close();
  }
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const archive = path.join(dir, 'Beta #副本.db');
  const active = path.join(dir, 'active.db');
  const output = path.join(dir, 'private', 'reports');
  fs.copyFileSync(template, archive);
  fs.copyFileSync(template, active);
  const run = () => exportBetaHistory(archive, active, output);
  return { archive, active, dir, output, run };
}

function seed(file: string, write: (db: Database.Database) => void) {
  const db = new Database(file, { fileMustExist: true });
  try {
    write(db);
  } finally {
    db.close();
  }
}

function session(db: Database.Database, id: string, title = id) {
  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,1,2)').run(id, title);
}

function message(db: Database.Database, sid: string, id: string, content: unknown, options: {
  role?: string; client?: string; meta?: unknown; time?: number; rewind?: number; tool?: string;
} = {}) {
  db.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at,rewind_at,tool_use_id)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id, sid, options.client ?? id, options.role ?? 'user',
    typeof content === 'string' ? content : JSON.stringify(content),
    options.meta ? JSON.stringify(options.meta) : null, options.time ?? 5, options.rewind ?? null, options.tool ?? null);
}

function fingerprint(file: string) {
  const stat = fs.statSync(file, { bigint: true });
  return { digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'), mtime: stat.mtimeNs, mode: stat.mode };
}

it('从真实迁移后的独立 WAL 快照导出缺失任务和同任务内新增消息，保持原库和备份不变', async () => {
  const { dir, archive, active, output, run } = fixture();
  seed(archive, db => {
    session(db, 'shared', '已有任务');
    session(db, 'new', '新增对话');
    session(db, 'empty', '空任务');
    session(db, 'unchanged', '不应出现的旧任务');
    message(db, 'shared', 'common', '已有消息');
    message(db, 'shared', 'replayed', '重复发送', { client: 'client-1' });
    message(db, 'shared', 'added', { text: '新的问题', files: [{ path: '附件地址' }] });
    message(db, 'shared', 'reply', [
      { type: 'text', text: '新的回答' }, { type: 'tool_result', text: '工具内容' },
    ], { role: 'assistant' });
    message(db, 'new', 'answer', JSON.stringify('第二条'), { role: 'assistant', time: 7 });
    message(db, 'new', 'question', '第一条', { time: 6 });
    db.exec("UPDATE sessions SET status='archived' WHERE id='new'");
  });
  seed(active, db => {
    session(db, 'shared');
    session(db, 'unchanged');
    message(db, 'shared', 'common', '正式版内容', { client: 'unrelated' });
    message(db, 'shared', 'original', '正式版内容', { client: 'client-1' });
  });
  const backup = active + '.bak.2026-01-01T00-00-00-000Z';
  fs.copyFileSync(active, backup);
  const before = [archive, active, backup].map(fingerprint);
  const file = await run();
  expect(path.dirname(file)).toBe(output);
  expect(path.isAbsolute(file)).toBe(true);
  const report = fs.readFileSync(file, 'utf8');
  expect(report).toContain('"task":"新增对话","missingTask":true');
  expect(report).toContain('"task":"已有任务","missingTask":false');
  expect(report).toContain('空任务');
  expect(report).toMatch(/第一条[\s\S]*第二条/);
  expect(report).toMatch(/新的问题[\s\S]*新的回答/);
  expect(report).not.toMatch(/不应出现|已有消息|重复发送|工具内容|附件地址|正式版内容/);
  if (process.platform === 'win32') {
    const acl = execFileSync(path.join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [file],
      { windowsHide: true, encoding: 'utf8' });
    expect(acl).toContain('(F)');
    expect(acl).not.toContain('(I)');
  } else {
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(output).mode & 0o777).toBe(0o700);
  }
  expect(await run()).not.toBe(file);
  expect([archive, active, backup].map(fingerprint)).toEqual(before);
  expect(fs.readdirSync(dir).sort()).toEqual([path.basename(archive), path.basename(active), path.basename(backup), 'private'].sort());
});

it('正式库在线时读取 WAL 已提交内容，不写主库、不做 checkpoint、不关闭写入连接', async () => {
  const { archive, active, run } = fixture();
  seed(archive, db => {
    session(db, 'same');
    message(db, 'same', 'sent', '已提交的内容');
  });
  const writer = new Database(active);
  onTestFinished(() => { writer.close(); });
  writer.pragma('wal_autocheckpoint=0');
  session(writer, 'same');
  message(writer, 'same', 'sent', '已提交的内容');
  const before = [active, active + '-wal'].map(fingerprint);
  const report = fs.readFileSync(await run(), 'utf8');
  expect(report).toContain('未发现可导出的差异');
  expect(report).not.toContain('已提交的内容');
  expect([active, active + '-wal'].map(fingerprint)).toEqual(before);
  message(writer, 'same', 'after', '还能继续写入');
  expect(writer.pragma('integrity_check', { simple: true })).toBe('ok');
});

it('排除已清空、已回退、已删除、隐藏及内部记录，标题和正文都脱敏', async () => {
  const { archive, active, run } = fixture();
  seed(archive, db => {
    for (const id of ['removed', 'hidden', 'worker', 'review', 'gone', 'cleared']) {
      session(db, id, '应排除-' + id);
      message(db, id, id, '应排除-' + id);
    }
    db.exec(`UPDATE sessions SET status='deleted' WHERE id='removed';
      UPDATE sessions SET hidden_at=2 WHERE id='hidden';
      UPDATE sessions SET orca_role='worker' WHERE id='worker';
      UPDATE sessions SET source='review' WHERE id='review';
      UPDATE sessions SET cleared_at=5 WHERE id='cleared'`);
    session(db, 'user', '保留标题 token=omit-me');
    message(db, 'user', 'plain', '正常文本 password=omit-me\n密码是 omit-me\nAuthorization: Bearer omit-me');
    message(db, 'user', 'cred', '密钥 sk-omit-me\nCookie: uid=omit-me');
    message(db, 'user', 'chinese', '我的 API Key 是 omit-me\n口令 omit-me');
    message(db, 'user', 'ui', '文字在前\n```cindy-ui\nomit-me\n```\n文字在后', { role: 'assistant' });
    for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'OPENSSH PRIVATE KEY']) {
      message(db, 'user', `pem-${label}`, `-----BEGIN ${label}-----\nomit-me`);
    }
    message(db, 'user', 'mixed', { text: '可见内容', images: [{ blob: 'omit-me' }] }, { meta: { notes: 'omit-me' } });
    message(db, 'user', 'rewound', 'omit-me', { rewind: 12 });
    message(db, 'user', 'tool', 'omit-me', { tool: 't' });
    message(db, 'user', 'malformed', '{"type":"tool_result","text":"omit-me"');
    message(db, 'user', 'structured', { type: 'tool_result', text: 'omit-me' });
    for (const role of ['thinking', 'tool_use', 'tool_result', 'ask_user', 'error', 'agent_switch']) {
      message(db, 'user', role, 'omit-me', { role });
    }
    message(db, 'user', 'auto', 'omit-me', { meta: { autoResume: true } });
    message(db, 'user', 'background', 'omit-me', { meta: { origin: { kind: 'orca' } } });
    message(db, 'user', 'inner', 'omit-me', { role: 'assistant', meta: { parentToolUseId: 't' } });
    message(db, 'user', 'card', 'omit-me', { role: 'assistant', meta: { mcpApp: true } });
  });
  seed(active, db => {
    session(db, 'gone');
    db.exec("UPDATE sessions SET status='deleted' WHERE id='gone'");
  });
  const report = fs.readFileSync(await run(), 'utf8');
  expect(report).toContain('保留标题');
  expect(report).toContain('正常文本');
  expect(report).toContain('可见内容');
  expect(report).toMatch(/文字在前.*文字在后/);
  expect(report).not.toMatch(/应排除|omit-me/);
});

it('归档库出现 WAL 或正式库缺少配套 SHM 时停止导出，不尝试修复文件', async () => {
  const { archive, active, output, run } = fixture();
  const wal = active + '-wal';
  fs.writeFileSync(wal, 'pending');
  await expect(run()).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(fs.readFileSync(wal, 'utf8')).toBe('pending');
  expect(fs.existsSync(active + '-shm')).toBe(false);
  fs.renameSync(wal, archive + '-wal');
  fs.writeFileSync(archive + '-shm', 'pending');
  await expect(run()).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(fs.readFileSync(archive + '-wal', 'utf8')).toBe('pending');
  expect(fs.readFileSync(archive + '-shm', 'utf8')).toBe('pending');
  expect(fs.existsSync(output)).toBe(false);
});

it('过期账号无法开始导出，写入前代次变化时清理空文件', async () => {
  const { archive, active, output } = fixture();
  await expect(exportBetaHistory(archive, active, output, () => false)).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(fs.existsSync(output)).toBe(false);
  let size: number | undefined;
  const current = () => {
    if (!fs.existsSync(output)) return true;
    const file = fs.readdirSync(output)[0];
    if (!file) return true;
    size = fs.statSync(path.join(output, file)).size;
    return false;
  };
  await expect(exportBetaHistory(archive, active, output, current)).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(size).toBe(0);
  expect(fs.readdirSync(output)).toEqual([]);
});

it('写完后账号代次发生变化时仅清理本次报告', async () => {
  const { archive, active, output, run } = fixture();
  const previous = await run();
  const before = fingerprint(previous);
  let sawReport = false;
  const current = () => {
    const file = fs.readdirSync(output).find(name => name !== path.basename(previous));
    if (!file) return true;
    sawReport = fs.readFileSync(path.join(output, file), 'utf8').includes('Cindy Beta');
    return !sawReport;
  };
  await expect(exportBetaHistory(archive, active, output, current)).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(sawReport).toBe(true);
  expect(fs.readdirSync(output)).toEqual([path.basename(previous)]);
  expect(fingerprint(previous)).toEqual(before);
});

it('清理期间原路径被替换时仅通过已打开的句柄清空报告，不删除替换文件', async () => {
  const { archive, active, output, dir } = fixture();
  const moved = path.join(dir, 'moved.txt');
  let replaced = '';
  const current = () => {
    if (!fs.existsSync(output)) return true;
    const file = fs.readdirSync(output)[0];
    if (!file || !fs.statSync(path.join(output, file)).size) return true;
    replaced = path.join(output, file);
    fs.renameSync(replaced, moved);
    fs.writeFileSync(replaced, '保留原路径的新文件');
    return false;
  };
  await expect(exportBetaHistory(archive, active, output, current)).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(fs.readFileSync(moved, 'utf8')).toBe('');
  expect(fs.readFileSync(replaced, 'utf8')).toBe('保留原路径的新文件');
});

it('拒绝读取异常库和非独立文件，不新建缺失数据库或泄漏本地路径', async () => {
  const { dir, archive, active, output } = fixture();
  const missing = path.join(dir, 'missing.db');
  const malformed = path.join(dir, 'invalid.db');
  fs.writeFileSync(malformed, 'not a database');
  for (const file of [missing, malformed]) {
    await expect(exportBetaHistory(archive, file, output)).rejects.toThrow(/^BETA_HISTORY_UNAVAILABLE$/);
  }
  expect(fs.existsSync(missing)).toBe(false);
  const linked = path.join(dir, 'link.db');
  fs.linkSync(archive, linked);
  await expect(exportBetaHistory(linked, active, output)).rejects.toThrow('BETA_HISTORY_UNAVAILABLE');
  expect(fs.existsSync(output)).toBe(false);
});

it('拒绝数据库目录、辅助文件或报告目录中的链接', async () => {
  const { dir, archive, active, run } = fixture();
  const link = path.join(root, path.basename(dir) + '-alias');
  fs.symlinkSync(dir, link, 'junction');
  try {
    await expect(exportBetaHistory(path.join(link, path.basename(archive)), active, dir)).rejects.toThrow();
    await expect(exportBetaHistory(archive, active, path.join(link, 'unexpected'))).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'unexpected'))).toBe(false);
    fs.symlinkSync(dir, archive + '-wal', 'junction');
    try {
      await expect(run()).rejects.toThrow();
    } finally {
      fs.unlinkSync(archive + '-wal');
    }
  } finally {
    fs.unlinkSync(link);
  }
});

it('整条略过超长消息并提示读者，保留其他可见文字', async () => {
  const { archive, run } = fixture();
  seed(archive, db => {
    session(db, 'large');
    message(db, 'large', 'a', '过长文本' + 'x'.repeat(100_000));
    message(db, 'large', 'b', '可以保留');
  });
  const report = fs.readFileSync(await run(), 'utf8');
  expect(report).toContain('可以保留');
  expect(report).toContain('部分消息过大');
  expect(report).not.toContain('过长文本');
});

it('报告达到字节上限时优先保留较新的完整消息，并在任务内按时间排序', async () => {
  const { archive, run } = fixture();
  seed(archive, db => {
    session(db, 'long');
    const chunk = '测试'.repeat(10_000);
    db.transaction(() => {
      for (let i = 0; i < 40; i++) message(db, 'long', String(i), '第' + i + '条' + chunk);
    })();
  });
  const report = fs.readFileSync(await run(), 'utf8');
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(report).toContain('已达到读取上限');
  expect(report).not.toContain('第0条');
  expect(report).toMatch(/第38条[\s\S]*第39条/);
  expect(report.trimEnd().endsWith('测试"}')).toBe(true);
});
