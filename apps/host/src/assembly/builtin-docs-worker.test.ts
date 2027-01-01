import assert from 'node:assert/strict';
import test from 'node:test';

import { HOST_PACKAGE_NODE_WORKERS } from '../../scripts/host-package-inputs.js';

test('Host package bundles the isolated read_sheet worker as an ESM entry', () => {
  assert.deepEqual(
    HOST_PACKAGE_NODE_WORKERS.filter(([entry]) => entry.endsWith('readSheetUtilityProcess.ts')),
    [['apps/desktop/src/main/doc-tools/readSheetUtilityProcess.ts', 'read-sheet.mjs']],
  );
});
