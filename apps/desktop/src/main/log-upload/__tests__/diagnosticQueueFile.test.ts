import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_QUEUE_FILE_BYTES, createDiagnosticQueueFileStorage } from '../diagnosticQueueFile';

describe('createDiagnosticQueueFileStorage', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-queue-'));
    file = path.join(dir, 'nested', 'structured-events.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns null when the file does not exist', async () => {
    expect(await createDiagnosticQueueFileStorage(file).getItem('queue')).toBeNull();
  });

  it('writes atomically with owner-only permissions and reads it back', async () => {
    const storage = createDiagnosticQueueFileStorage(file);
    await storage.setItem('queue', '{"v":1}');
    expect(await storage.getItem('queue')).toBe('{"v":1}');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['structured-events.json']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('ignores oversized files instead of loading them', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(MAX_QUEUE_FILE_BYTES + 1));
    expect(await createDiagnosticQueueFileStorage(file).getItem('queue')).toBeNull();
  });

  it('propagates read errors other than a missing file', async () => {
    fs.mkdirSync(file, { recursive: true });
    await expect(createDiagnosticQueueFileStorage(file).getItem('queue')).rejects.toBeTruthy();
  });

  it('removes the file and tolerates a missing one', async () => {
    const storage = createDiagnosticQueueFileStorage(file);
    await storage.setItem('queue', '{}');
    await storage.removeItem('queue');
    expect(fs.existsSync(file)).toBe(false);
    await expect(storage.removeItem('queue')).resolves.toBeUndefined();
  });
});
