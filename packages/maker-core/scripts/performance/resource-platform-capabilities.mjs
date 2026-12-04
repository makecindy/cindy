/** Capability decisions for resource-only runners. Never starts/downloads a runtime. */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { binaryRelativePathFor } from '../../../../scripts/ensure-agent-binaries.mjs';
export function resourceCapability(scenario, platform = process.platform) {
  if (!['win32', 'linux', 'darwin'].includes(platform)) return { supported: false, reason: 'unsupported-platform' };
  if (['process-counters', 'engine-resource-concurrency', 'pi-session-concurrency'].includes(scenario))
    return { supported: true, reason: platform === 'win32' ? 'windows-source-preserved' : 'implemented-device-validation-pending' };
  if (['full-desktop-startup', 'desktop-worker', 'worker-readiness', 'h1-login-idle', 'h6-physical-readiness'].includes(scenario))
    return { supported: platform === 'win32', reason: platform === 'win32' ? 'windows-identity-and-guard' : 'unsupported-windows-os-identity-or-diagnostic' };
  if (['idle-run', 'resource-stability', 'h5'].includes(scenario))
    return { supported: platform === 'win32', reason: platform === 'win32' ? 'windows-offscreen-fixture' : 'unsupported-fixture-offscreen-isolation-not-enabled' };
  return { supported: false, reason: 'unknown-scenario' };
}
export function nativeResourceBinary(root, engine, platform = process.platform, arch = process.arch) {
  const dirs = { codex: 'codex-package-bin', claude: 'claude-code-bin', pi: 'pi-bin', ripgrep: 'ripgrep-bin' };
  if (!dirs[engine]) throw Error('unknown-resource-engine');
  const target = `${platform}-${arch}`;
  const binary = path.join(root, 'apps', dirs[engine], target, binaryRelativePathFor(engine, target));
  return { binary, available: existsSync(binary), target };
}
