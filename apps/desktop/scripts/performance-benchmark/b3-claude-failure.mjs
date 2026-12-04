import {createHash} from 'node:crypto';
import path from 'node:path';
import {lstat, readdir, readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

export function matchB3ClaudeFailure(lines, sdkId, prompt, requests, attempt) {
  const owned = requests.filter(r => r.engine === 'claude-code' && r.scope === 'primary' &&
    r.attemptId === attempt && r.windowAttemptId === attempt && r.status === 400 && Number.isFinite(r.finishedAtMs));
  const ids = new Set(owned.map(r => r.requestId));
  const records = lines.map((line,i) => ({row:JSON.parse(line),line:i+1}));
  const own = records.filter(({row}) => row.sessionId === sdkId && row.isSidechain !== true);
  const user = own.filter(({row}) => row.type === 'user' && row.message?.role === 'user' &&
    (row.message.content === prompt || (Array.isArray(row.message.content) && row.message.content.length === 1 &&
      row.message.content[0]?.type === 'text' && row.message.content[0].text === prompt)));
  if (user.length !== 1 || !user[0].row.uuid || !owned.length || owned.length !== ids.size) return null;
  const rowsById = new Map(own.filter(({row}) => row.uuid).map(entry => [entry.row.uuid,entry]));
  const matches = own.filter(({row,line}) => {
    if (row.type !== 'assistant' || row.isApiErrorMessage !== true || row.apiErrorStatus !== 400 ||
      row.message?.role !== 'assistant' || !ids.has(row.requestId) || line <= user[0].line ||
      !row.message.content?.some(p => p.type === 'text' && p.text?.includes('B3 controlled input rejection ' + row.requestId))) return false;
    let next = rowsById.get(row.parentUuid), previous = line;
    while (next && next.line < previous) {
      if (next.row.type === 'user') return next === rowsById.get(user[0].row.uuid);
      previous = next.line;
      next = rowsById.get(next.row.parentUuid);
    }
    return false;
  });
  if (matches.length !== 1) return null;
  const m = matches[0];
  return {requestId:m.row.requestId, errorStatus:400, line:m.line, requestLine:user[0].line,
    nativeLineSha256:createHash('sha256').update(lines[m.line-1]).digest('hex')};
}

export async function readB3ClaudeFailure(config, sdkId, prompt, requests, attempt) {
  if (!/^[a-f0-9-]{36}$/.test(sdkId ?? '') || !config) return null;
  const root = path.join(config,'projects');
  for (let poll=0; poll<10; poll++) {
    const dirs = await readdir(root,{withFileTypes:true}).catch(e => {if(e.code==='ENOENT')return [];throw e;});
    const files = [];
    for (const dir of dirs.filter(d => d.isDirectory())) {
      const file = path.join(root,dir.name,sdkId+'.jsonl');
      const info = await lstat(file).catch(e => {if(e.code==='ENOENT')return null;throw e;});
      if (info?.isFile() && info.nlink === 1 && info.size <= 16*1024*1024) files.push(file);
    }
    if (files.length > 1) return null;
    if (files.length === 1) {
      const raw = await readFile(files[0],'utf8');
      const complete = raw.slice(0, raw.lastIndexOf('\n') + 1).trimEnd();
      const result = complete && matchB3ClaudeFailure(complete.split(/\r?\n/),sdkId,prompt,requests,attempt);
      if (result) return result;
    }
    if (poll < 9) await delay(200);
  }
  return null;
}
