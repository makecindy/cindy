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
  const script = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const forbidden = /(?:^|[/.:])(?:electron|recoveryArchive|legacyRuntimeGuard)(?:[./?#]|$)/;
    registerHooks({ resolve(specifier, context, next) {
      const refuse = id => {
        if (forbidden.test(id.replaceAll(String.fromCharCode(92), '/'))) {
          throw Object.assign(new Error('Forbidden restore planner dependency: ' + id), { code: 'ERR_MODULE_NOT_FOUND' });
        }
      };
      refuse(specifier);
      const result = next(specifier, context);
      refuse(result.url);
      return result;
    } });
    await assert.rejects(import('electron'), { code: 'ERR_MODULE_NOT_FOUND', message: 'Forbidden restore planner dependency: electron' });
    const planner = await import(pathToFileURL(process.argv[1]).href);
    const getWorktreeRestorePlan = planner.getWorktreeRestorePlan ?? planner.default?.getWorktreeRestorePlan;
    assert.equal(typeof getWorktreeRestorePlan, 'function');
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, entry]);
});
