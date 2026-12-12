import { readFileSync } from 'node:fs';
import process from 'node:process';

import { renderHelpKnowledgeModule } from './gen-help-kb.mjs';

const { outPath, content } = renderHelpKnowledgeModule();

let committed = '';
try {
  committed = readFileSync(outPath, 'utf8');
} catch {
  committed = '';
}

const norm = (s) => s.replace(/\r\n/g, '\n');

if (norm(committed) !== norm(content)) {
  console.error('❌  [help-kb-guard] FAIL — helpKnowledge.generated.ts is out of sync with help-knowledge/*.md');
  console.error('    Fix: run `pnpm gen:help-kb` and commit the regenerated file.');
  process.exit(1);
}

console.log('✅  [help-kb-guard] PASS — generated KB is in sync with help-knowledge/*.md');
