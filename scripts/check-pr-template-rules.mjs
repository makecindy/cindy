#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SCRIPT_DIR, '..');

const read = (path) => readFileSync(path, 'utf8');

const template = read(join(ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md'));
const requiredSections = ['这次改了什么', '怎么验证的', '风险'];
const errors = [];

const actualSections = [...template.matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim());
for (const section of requiredSections) {
  if (!actualSections.includes(section)) {
    errors.push(`缺少二级标题「${section}」`);
  } else if (actualSections.indexOf(section) !== actualSections.lastIndexOf(section)) {
    errors.push(`存在重复的二级标题「${section}」`);
  }
}
for (const section of actualSections) {
  if (!requiredSections.includes(section)) {
    errors.push(`存在未声明的二级标题「${section}」`);
  }
}

if (errors.length > 0) {
  console.error('PR 模板结构不符合公开贡献契约：');
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log('PR 模板结构符合公开贡献契约');
