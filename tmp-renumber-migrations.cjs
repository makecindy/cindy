// 一次性：把本 PR 的迁移顺延到上游 0176 之后（0177/0178）。
// 输入：git 中的 HEAD（本 PR）与 upstream/main（上游），磁盘上的冲突文件。
// 输出：重写 _journal.json + 3 个 snapshot，并重命名 sql 文件。
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = process.cwd();
const drizzle = path.join(root, 'apps/desktop/drizzle');
const meta = path.join(drizzle, 'meta');

const gitShow = (ref, p) => execSync(`git show ${ref}:${p}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const upJournal = JSON.parse(gitShow('upstream/main', 'apps/desktop/drizzle/meta/_journal.json'));
const upSnapshot = JSON.parse(gitShow('upstream/main', 'apps/desktop/drizzle/meta/0176_snapshot.json'));
const head176 = JSON.parse(gitShow('HEAD', 'apps/desktop/drizzle/meta/0176_snapshot.json'));
const head177 = JSON.parse(gitShow('HEAD', 'apps/desktop/drizzle/meta/0177_snapshot.json'));

const newId = () => crypto.randomUUID();

// 1) 0177 = 上游 0176 + lifecycle/resident_config 两列
const snap177 = structuredClone(upSnapshot);
snap177.id = newId();
snap177.prevId = upSnapshot.id;
snap177.tables.schedules.columns.lifecycle = head176.tables.schedules.columns.lifecycle;
snap177.tables.schedules.columns.resident_config = head176.tables.schedules.columns.resident_config;

// 2) 0178 = 0177 + schedule_resident_leases 表
const snap178 = structuredClone(snap177);
snap178.id = newId();
snap178.prevId = snap177.id;
snap178.tables.schedule_resident_leases = head177.tables.schedule_resident_leases;

// 3) journal：上游全量 + 两条顺延条目
const journal = JSON.parse(JSON.stringify(upJournal));
// 上游最后一条已占用 idx 176
const lastWhen = upJournal.entries[upJournal.entries.length - 1].when;
journal.entries.push(
  { idx: 177, version: '6', when: lastWhen + 1000, tag: '0177_schedule_resident_lifecycle', breakpoints: true },
  { idx: 178, version: '6', when: lastWhen + 2000, tag: '0178_resident_executor_leases', breakpoints: true },
);

// 4) 写盘：重命名 sql，写 snapshot 与 journal
fs.renameSync(path.join(drizzle, '0176_schedule_resident_lifecycle.sql'), path.join(drizzle, '0177_schedule_resident_lifecycle.sql'));
fs.renameSync(path.join(drizzle, '0177_resident_executor_leases.sql'), path.join(drizzle, '0178_resident_executor_leases.sql'));
fs.renameSync(path.join(meta, '0177_snapshot.json'), path.join(meta, '0178_snapshot.json'));
fs.writeFileSync(path.join(meta, '0177_snapshot.json'), JSON.stringify(snap177, null, 2) + '\n');
fs.writeFileSync(path.join(meta, '0178_snapshot.json'), JSON.stringify(snap178, null, 2) + '\n');
fs.writeFileSync(path.join(meta, '_journal.json'), JSON.stringify(journal, null, 2) + '\n');

console.log('journal entries:', journal.entries.length);
console.log('tail:', journal.entries.slice(-3).map((e) => `${e.idx}:${e.tag}`).join(' | '));
console.log('0177 id:', snap177.id, 'prevId:', snap177.prevId);
console.log('0178 id:', snap178.id, 'prevId:', snap178.prevId);
