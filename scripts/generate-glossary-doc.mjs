#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeDocEol, renderGlossaryDoc } from './shared/glossary-doc.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GLOSSARY_PATH = path.join(repoRoot, 'i18n', 'glossary.json');
const DOC_PATH = path.join(repoRoot, 'i18n', 'GLOSSARY.md');

const checkOnly = process.argv.includes('--check');

const glossary = JSON.parse(fs.readFileSync(GLOSSARY_PATH, 'utf8'));
const rendered = renderGlossaryDoc(glossary);

if (checkOnly) {
  const existing = fs.existsSync(DOC_PATH) ? fs.readFileSync(DOC_PATH, 'utf8') : '';
  if (normalizeDocEol(existing) !== normalizeDocEol(rendered)) {
    console.error(
      '[generate-glossary-doc] ❌ i18n/GLOSSARY.md 与 i18n/glossary.json 不同步。\n' +
        '  运行 pnpm i18n:glossary-doc 重新生成。',
    );
    process.exit(1);
  }
  console.log('[generate-glossary-doc] ✅ GLOSSARY.md 与术语表同步');
  process.exit(0);
}

fs.writeFileSync(DOC_PATH, rendered, 'utf8');
console.log(
  `[generate-glossary-doc] ✅ 已生成 ${path.relative(repoRoot, DOC_PATH)}` +
    `(${glossary.terms.length} 条术语)`,
);
