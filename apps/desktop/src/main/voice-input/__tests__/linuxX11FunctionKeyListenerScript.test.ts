import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const PYTHON_PATH = '/usr/bin/python3';
const SCRIPT_PATH = path.resolve(
  __dirname,
  '../../../../native/voice-input/linux-x11-function-key-listener.py',
);

it.skipIf(process.platform !== 'linux' || !existsSync(PYTHON_PATH))(
  'keeps queued chords and mid-press mapping changes from confusing the Linux X11 key listener',
  () => {
    const out = execFileSync(PYTHON_PATH, ['-I', '-B', SCRIPT_PATH, '--self-test'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(out).toContain('self-test passed');
  },
);
