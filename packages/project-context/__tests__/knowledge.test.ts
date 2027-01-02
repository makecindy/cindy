import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeFrontmatter, readKnowledgeFile, writeKnowledgeFile } from '../src/knowledge.js';

test('knowledge files round-trip and their headers are parsed as plain data only', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pctx-knowledge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'math.md');
  const frontmatter = makeFrontmatter({ id: 'math', type: 'module', covers: ['packages/math/**'], head: 'abc' });

  writeKnowledgeFile(file, frontmatter, '# Math\n');
  assert.deepEqual(readKnowledgeFile(file), { frontmatter, body: '# Math\n' });

  const body = `---js\n${JSON.stringify(frontmatter)}\n---\nText\n`;
  writeKnowledgeFile(file, frontmatter, body);
  assert.ok(readFileSync(file, 'utf8').endsWith(body));
  assert.deepEqual(readKnowledgeFile(file), { frontmatter, body });

  writeFileSync(file, body);
  assert.throws(() => readKnowledgeFile(file), /Unsupported frontmatter language/);
});
