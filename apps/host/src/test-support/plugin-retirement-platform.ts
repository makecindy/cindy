import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { desktopTaskWriter } from '../../../desktop/src/main/maker-ipc/pluginTaskWriterCore.js';

const [root, system, fault] = process.argv.slice(2);
const paths = linuxCutoverPaths(root, 'global');
const win = system === 'win32';
const destination = win ? join(paths.source, 'handover-reboot.sqlite') : paths.receipt;
const boot = (win ? 'win32:v2:' : system + ':') + randomUUID();
const bootModuleUrl = new URL('../../../desktop/src/main/localDb/schemaMigrationBootIdentity.ts', import.meta.url).href;
const physical = new URL('../../../desktop/src/main/windowsPhysicalPathCore.ts', import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  function module(source: string) {
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  if (specifier.endsWith('/schemaMigrationBootIdentity.js'))
    return module('export * from ' + JSON.stringify(bootModuleUrl) + ';export async function readSchemaMigrationBootIdentity(){return ' + JSON.stringify(boot) + '}');
  if (win && process.platform !== 'win32' && specifier === './windowsPhysicalPathCore.js')
    return module('import {resolveVerifiedWindowsPhysicalPath as resolve} from ' + JSON.stringify(physical) +
      ';export function resolveVerifiedWindowsPhysicalPath(io,path,opts){return resolve(io,path,{...opts,hostPlatform:"darwin"})}');
  if (win && process.platform !== 'win32' && specifier === './utils/pinnedDirectory.js')
    return module('import {linkSync,unlinkSync} from "node:fs";' +
      'export function publishPinnedSiblingSync(source,destination){linkSync(source,destination);unlinkSync(source)}');
  return next(specifier, context);
} });
const { retireDesktopTransports } = await import('../../../desktop/src/main/host-cutover-launch.js');
hook.deregister();
Object.defineProperty(process, 'platform', { value: system, configurable: true });
const owner = { dataOwnerId: 'A', generation: 7 };
const leave = desktopTaskWriter.enter();
const closing = Promise.withResolvers<void>();
let held = true;
const retiring = retireDesktopTransports(paths.source, () => owner, () => {
  if (fault === 'late-uncertain' && existsSync(dirname(destination)) &&
      readdirSync(dirname(destination)).some(name => name.startsWith('.handover-'))) desktopTaskWriter.markUncertain();
  return held;
}, async () => {
  assert.throws(() => desktopTaskWriter.enter(), /retired/);
  closing.resolve();
}, win ? undefined : paths, win);
await Promise.race([closing.promise, retiring]);
await new Promise<void>(resolve => setImmediate(resolve));
assert.equal(existsSync(destination), false);
if (fault === 'uncertain') desktopTaskWriter.markUncertain();
if (fault === 'epoch') owner.generation++;
if (fault === 'lease') held = false;
leave();
if (fault) await assert.rejects(retiring);
else await retiring;
assert.equal(existsSync(destination), !fault);
