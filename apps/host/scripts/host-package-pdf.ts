import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import path from 'node:path';
import { build, type BuildOptions } from 'esbuild';

export async function buildReviewPdfEntries(bin: string, options: BuildOptions) {
  for (const name of ['worker', 'supervisor']) {
    await build({ ...options, entryPoints: ['apps/host/src/assembly/review/pdf-' + name + '.ts'],
      outfile: path.join(bin, 'review-pdf-' + name + '.mjs'), format: 'esm' });
  }
}

export function reviewPdfFixture() {
  const stream = 'BT /F1 12 Tf 72 720 Td (Host PDF package) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'];
  let text = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  objects.forEach((object, index) => {
    offsets.push(String(text.length).padStart(10, '0') + ' 00000 n ');
    text += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  const table = text.length;
  return new Uint8Array(Buffer.from(text + 'xref\n0 6\n' + offsets.join('\n') +
    '\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + table + '\n%%EOF'));
}

export async function verifyPackagedReviewPdf(dir: string, home: string, env: NodeJS.ProcessEnv) {
  const bin = path.join(dir, 'bin');
  const child = fork(path.join(bin, 'review-pdf-supervisor.mjs'), [String(Date.now() + 5_000)], {
    cwd: home, env, execPath: path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node'),
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
  });
  let response: unknown;
  let sent = false;
  try {
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve);
      child.once('error', reject);
    });
    child.on('message', (message: { ready?: boolean }) => {
      if (message.ready && !sent) {
        sent = true;
        child.send({ id: 'probe', kind: 'extract', data: reviewPdfFixture(), maxChars: 500, maxPages: 1 });
      } else if (!message.ready) response = message;
    });
    assert.equal(await closed, 0);
    assert.deepEqual(response, { id: 'probe', ok: true,
      result: { sections: ['--- 第 1 页 ---\nHost PDF package'], pagesInspected: 1, numPages: 1, clipped: false } });
  } finally {
    if (child.connected) child.disconnect();
  }
}
