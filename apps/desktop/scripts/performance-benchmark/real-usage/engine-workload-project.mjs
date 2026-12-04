import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm, stat } from 'node:fs/promises';

export const workloadHash = (value) => createHash('sha256').update(value).digest('hex');
export function boundedInteger(value, fallback, min, max, name) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid workload ${name}`);
  return n;
}
/** Deterministic synthetic content; no reads of user project/profile directories. */
export async function createWorkloadProject(
  parent,
  { seed = 'workload', files = 4, lines = 16 } = {},
) {
  files = boundedInteger(files, 4, 1, 128, 'files');
  lines = boundedInteger(lines, 16, 1, 4096, 'lines');
  await mkdir(parent, { recursive: true });
  const base = await realpath(parent),
    root = await mkdtemp(path.join(base, 'engine-workload-'));
  const code = workloadHash(String(seed)).slice(0, 24),
    entries = [];
  for (let i = 0; i < files; i++) {
    const name = `module-${i}.txt`,
      contents =
        Array.from({ length: lines }, (_, j) => `record ${i}:${j} owner=${code} state=before`).join(
          '\n',
        ) + '\n';
    await writeFile(path.join(root, name), contents, { flag: 'wx' });
    entries.push({ name, sha256: workloadHash(contents), bytes: Buffer.byteLength(contents) });
  }
  const changed = `owner=${code}\nstate=after\n`;
  await mkdir(path.join(root, 'src'));
  const source = `export const owner = ${JSON.stringify(code)};\nexport function total(rows) { return rows.reduce((a, row) => a + row.value, 0); }\n`;
  const guide =
    '# Synthetic project\nSearch module text records, inspect src/index.js, write result.txt and read it back.\n';
  for (const [name, contents] of [
    ['src/index.js', source],
    ['README.md', guide],
  ]) {
    await writeFile(path.join(root, name), contents, { flag: 'wx' });
    entries.push({ name, sha256: workloadHash(contents), bytes: Buffer.byteLength(contents) });
  }
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz0AAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(path.join(root, 'synthetic-pixel.png'), image, { flag: 'wx' });
  entries.push({
    name: 'synthetic-pixel.png',
    sha256: workloadHash(image),
    bytes: image.length,
    layer: 'fixture-only-not-visual-model-proof',
  });
  let cleaned = false;
  return {
    root,
    code,
    entries,
    datasetId: workloadHash(JSON.stringify({ seed, entries })),
    changed,
    steps: [
      {
        kind: 'project-read',
        actions: [
          { tool: 'read', args: { path: 'src/index.js' } },
          { tool: 'read', args: { path: 'README.md' } },
        ],
      },
      {
        kind: 'project-search',
        actions: [
          { tool: 'grep', args: { pattern: code, path: '.' } },
          { tool: 'read', args: { path: 'module-1.txt' } },
        ].slice(0, files > 1 ? 2 : 1),
      },
      {
        kind: 'project-edit',
        actions: [
          { tool: 'write', args: { path: 'result.txt', content: changed } },
          { tool: 'read', args: { path: 'result.txt' } },
        ],
      },
      { kind: 'structured-output', actions: [] },
    ],
    async verify() {
      const bytes = await readFile(path.join(root, 'result.txt'));
      return {
        confirmed: bytes.toString() === changed,
        sha256: workloadHash(bytes),
        bytes: bytes.length,
      };
    },
    async cleanup() {
      if (cleaned) return { confirmed: true, released: true };
      const target = await realpath(root);
      if (path.dirname(target) !== base || !path.basename(target).startsWith('engine-workload-'))
        throw new Error('Owned project cleanup boundary changed');
      await rm(target, { recursive: true, force: false });
      cleaned = true;
      return {
        confirmed: await stat(target).then(
          () => false,
          () => true,
        ),
        released: true,
      };
    },
  };
}

/** Reuses account-scene's real UI/native measure callback; never fabricates a UI receipt. */
export async function runProjectExperience({ measure, save, project, rounds = 4 }) {
  rounds = boundedInteger(rounds, 4, 4, 10000, 'rounds');
  const turns = [];
  for (let i = 0; i < rounds; i++) {
    const step = project.steps[i % project.steps.length],
      marker = workloadHash(`${project.datasetId}:${i}`).slice(0, 24);
    const instructions = {
      'project-read': `Read ${path.join(project.root, 'module-0.txt')} with a tool and report its owner value.`,
      'project-search': `Search the text files in ${project.root} for state=before and read a matching file.`,
      'project-edit': `Write exactly ${JSON.stringify(project.changed)} to ${path.join(project.root, 'result.txt')} and read it back with a tool.`,
      'structured-output':
        'Produce several paragraphs, a fenced code sample, a Markdown table and a Mermaid graph.',
    };
    const turn = await measure(
      { marker, prompt: `${instructions[step.kind]} Start the answer with ${marker}.` },
      `project-${i}-`,
    );
    turns.push(turn);
  }
  const verified = await project.verify();
  if (!verified.confirmed) throw new Error('Project modification not verified');
  await save('project-workload', {
    datasetId: project.datasetId,
    entries: project.entries,
    verified,
    attempts: turns.map((t) => t.acceptance),
  });
  return {
    files: turns.flatMap((t) => t.files ?? []),
    acceptance: { kind: 'project-workload', attemptIds: turns.map((t) => t.acceptance.attemptId) },
  };
}
