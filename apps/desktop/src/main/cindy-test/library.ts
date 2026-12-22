import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CindyTestLibrary, CindyTestInput } from '../../shared/cindyTest.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { requireObject, requireBoundedString, optionalBoundedString } from '../utils/ipcValidate.js';

export function readLibrary(file: string): CindyTestLibrary {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(data?.cases) || !data.defaults) throw Error('INVALID_LIBRARY');
    for (const { input } of data.cases) {
      if (input?.rules !== undefined || typeof input?.goal !== 'string') continue;
      const match = /^目标：(.+)\r?\n操作条件：(.+)\r?\n停止条件：(.+)\r?\n通过条件：(.+)$/u.exec(input.goal);
      if (!match || match.slice(2).some(value => !value.trim() || value.length > 800)) continue;
      const [, goal, actWhen, stopWhen, passWhen] = match;
      input.goal = goal;
      input.rules = { actWhen, stopWhen, passWhen };
    }
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { defaults: {}, cases: [] };
  }
}

export function changeLibrary(file: string, op: 'save' | 'delete' | 'defaults', raw: unknown,
  parse: (input: unknown) => CindyTestInput, route: (value: unknown) => NonNullable<CindyTestInput['execution']>) {
  const db = readLibrary(file);
  const args = requireObject(raw);
  if (op === 'defaults') {
    db.defaults = {
      ...(args.decision == null ? {} : { decision: route(args.decision) }),
      ...(args.execution == null ? {} : { execution: route(args.execution) }),
    };
  } else {
    const id = optionalBoundedString(args.id, 'id', 36);
    const index = db.cases.findIndex(item => item.id === id);
    if ((id !== undefined || op === 'delete') && index < 0) throw Error('CASE_NOT_FOUND');
    if (op === 'delete') db.cases.splice(index, 1);
    else {
      const name = requireBoundedString(args.name, 'name', 160).trim();
      const folder = (optionalBoundedString(args.folder, 'folder', 256) ?? '').trim();
      const value = requireObject(args.input);
      const { target, count, rules, control, tracking } = parse(value);
      const goal = requireBoundedString(value.goal, 'goal', 1500).trim();
      if (!name || !goal || count < 1 || count > 100) throw Error('INVALID_CASE');
      const input: CindyTestInput = { target, count, goal };
      if (rules) input.rules = rules;
      if (control) input.control = control;
      if (tracking) input.tracking = tracking;
      if (target === 'window') {
        input.windowTitle = requireBoundedString(value.windowTitle, 'windowTitle', 512).trim();
        if (!input.windowTitle) throw Error('INVALID_CASE');
      } else if (target === 'site') {
        const url = new URL(requireBoundedString(value.url, 'url', 4096));
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('INVALID_CASE');
        input.url = url.href;
      } else if (target === 'android' || target === 'vm') {
        input.id = requireBoundedString(value.id, 'id', 512);
      }
      const item = { id: id ?? randomUUID(), name, folder, input };
      if (index < 0) db.cases.push(item);
      else db.cases[index] = item;
    }
  }
  atomicWriteFileSync(file, JSON.stringify(db));
  return db;
}
