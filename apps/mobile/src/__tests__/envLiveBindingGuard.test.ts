import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_ROOT = path.resolve(SRC_ROOT, '..', 'app');

const LIVE_BINDINGS = [
  'AUTH_API_BASE_URL',
  'OAUTH_BROKER_API_BASE_URL',
  'DEVICE_LINK_API_BASE_URL',
];

const TOP_LEVEL_CAPTURE = new RegExp(
  `^(?:export )?const [^=\\n]+=[^\\n]*(?<![A-Za-z0-9_$])(?:${LIVE_BINDINGS.join('|')})\\b`,
  'm',
);

function* walkSourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === '__tests__') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkSourceFiles(full);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield full;
  }
}

describe('env live binding 不允许被模块顶层 const 捕获', () => {
  it('src 下无顶层捕获', () => {
    const envFile = path.join(SRC_ROOT, 'config', 'env.ts');
    const violations: string[] = [];
    const files = [...walkSourceFiles(SRC_ROOT), ...walkSourceFiles(APP_ROOT)];
    for (const file of files) {
      if (file === envFile) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (!content.includes("from '@/config/env'") && !content.includes('from "@/config/env"')) {
        continue;
      }
      if (TOP_LEVEL_CAPTURE.test(content)) {
        violations.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(
      violations,
      `以下文件在模块顶层 const 捕获了 env live binding(改成惰性函数,调用时读取):\n${violations.join('\n')}`,
    ).toEqual([]);
  });
});
