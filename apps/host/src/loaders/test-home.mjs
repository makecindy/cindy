import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const testFile = /\.test\.(mjs|ts)$/.test(process.argv[1] ?? '');
if (testFile || !process.env.CINDY_HOST_TEST_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'host-home-'));
  process.once('exit', () => {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    } catch (error) {
      const code = typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? error.code : 'UNKNOWN';
      process.stderr.write(`Host test home cleanup failed (${code})\n`);
    }
  });
  process.env.CINDY_HOST_TEST_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of [
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'OLLAMA_MODELS',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'APPDATA', 'LOCALAPPDATA', 'CINDY_HOST_APP_DATA_DIR', 'CINDY_HOST_DATA_DIR', 'XDT_USER_DATA_DIR',
    'GIT_CONFIG_GLOBAL', 'XDT_OFFICIAL_SHARED_PROFILE',
  ]) delete process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  }
  assert.equal(homedir(), home, 'Host tests require an isolated home directory');
}
