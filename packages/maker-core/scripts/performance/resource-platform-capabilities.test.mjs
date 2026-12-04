import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceCapability, nativeResourceBinary } from './resource-platform-capabilities.mjs';
test('resource process sources run on supported OS while Windows diagnostics stay isolated', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const scenario of ['process-counters', 'engine-resource-concurrency', 'pi-session-concurrency']) assert(resourceCapability(scenario, platform).supported);
    for (const scenario of ['full-desktop-startup', 'idle-run', 'resource-stability', 'h5', 'desktop-worker', 'worker-readiness', 'h1-login-idle'])
      assert.equal(resourceCapability(scenario, platform).supported, platform === 'win32');
  }
  assert.equal(resourceCapability('unknown', 'linux').supported, false);
});
test('native binary resolution reuses repository layout and platform suffix', () => {
  assert(nativeResourceBinary('/repo', 'codex', 'linux', 'x64').binary.replaceAll('\\', '/').endsWith('/apps/codex-package-bin/linux-x64/bin/codex'));
  assert(nativeResourceBinary('/repo', 'pi', 'darwin', 'arm64').binary.replaceAll('\\', '/').endsWith('/apps/pi-bin/darwin-arm64/pi'));
  assert(nativeResourceBinary('/repo', 'claude', 'win32', 'x64').binary.replaceAll('\\', '/').endsWith('/apps/claude-code-bin/win32-x64/claude.exe'));
});
