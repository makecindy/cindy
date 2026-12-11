import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { readWindowsMachineId, windowsMachineIdBinary } from '../../../desktop/src/main/windowsMachineId.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

export function readHostMachineId(): string {
  if (process.platform === 'win32') {
    const { machineIdResources, packaged } = hostRuntimeLayout();
    const binary = windowsMachineIdBinary(machineIdResources);
    if (packaged || existsSync(binary)) return readWindowsMachineId(binary);
  }
  const { machineIdSync } = createRequire(import.meta.url)('node-machine-id');
  return machineIdSync();
}
