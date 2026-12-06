/*
 * Test value: the Host must load the shared planner in Node without the desktop archive
 * and runtime guards. A static edge to any forbidden module is the smallest regression.
 * Exercise actual Node resolution in a child process. Tier: headless module integration.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the restore planner loads with Electron and desktop recovery modules unresolvable', async () => {
  const entry = fileURLToPath(new URL('../../../desktop/src/main/worktree/restorePlanCore.ts', import.meta.url));
  const rawHook = JSON.stringify(new URL('../loaders/raw-hook.mjs', import.meta.url).href);
  const hook = `
    import { resolve as resolveSource } from ${rawHook};
    export { load, loadSync } from ${rawHook};
    const forbidden = /(?:^|[/.:])(?:electron|recoveryArchive|legacyRuntimeGuard)(?:[./?#]|$)/;
    export function resolve(specifier, context, next) {
      const refuse = id => {
        if (forbidden.test(id.replaceAll(String.fromCharCode(92), '/'))) {
          throw Object.assign(new Error('Forbidden restore planner dependency: ' + id), { code: 'ERR_MODULE_NOT_FOUND' });
        }
      };
      refuse(specifier);
      const check = resolved => {
        refuse(resolved.url);
        return resolved;
      };
      const result = resolveSource(specifier, context, next);
      return typeof result?.then === 'function' ? result.then(check) : check(result);
    }
  `;
  const loader = JSON.stringify('data:text/javascript,' + encodeURIComponent(hook));
  const script = `
    import assert from 'node:assert/strict';
    import * as nodeModule from 'node:module';
    import { pathToFileURL } from 'node:url';
    import { useSynchronousHooks } from ${JSON.stringify(new URL('../loaders/hook-mode.mjs', import.meta.url).href)};
    if (useSynchronousHooks) {
      const { resolve, loadSync } = await import(${loader});
      nodeModule.registerHooks({ resolve, load: loadSync });
    } else {
      nodeModule.register(${loader});
    }
    await assert.rejects(import('electron'), { code: 'ERR_MODULE_NOT_FOUND', message: 'Forbidden restore planner dependency: electron' });
    const planner = await import(pathToFileURL(process.argv[1]).href);
    assert.equal(typeof planner.getWorktreeRestorePlan, 'function');
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, entry]);
});
