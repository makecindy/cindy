import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
const rows = readFileSync(process.argv[2] ?? path.join(homedir(), 'cindy-logout-probe/probe.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const term = rows.find(row => row.who === 'HOST' && row.event === 'SIGTERM');
const ready = rows.find(row => row.event === 'READY-TO-RESTART');
const last = rows.at(-1).at;
console.log('Host 收到 SIGTERM:', term ? new Date(term.at).toISOString() : '没有记录到', '｜之后还活了', term ? last - term.at : '-', 'ms');
for (const variant of new Set(rows.filter(row => row.event === 'type').map(row => row.variant))) {
  const type = rows.filter(row => row.event === 'type' && row.variant === variant).map(row => row.type.replace(/.*=/, '').replaceAll('"', '')).join(' → ');
  const gone = rows.find(row => row.event === 'placeholder-exit' && row.variant === variant);
  const own = rows.filter(row => row.who === variant && ready && row.at > ready.at).map(row => row.event + '@' + (term ? row.at - term.at : row.at)).join(' ');
  console.log(variant.padEnd(34), type.padEnd(34), gone ? `退出 code=${gone.code} signal=${gone.signal} 相对 SIGTERM ${term ? gone.at - term.at : '?'}ms` : '一直在', own);
}
