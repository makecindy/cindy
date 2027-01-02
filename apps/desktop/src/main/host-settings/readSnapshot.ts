import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { officialAccountFingerprint } from '../hook-control/accountFingerprint.js';
import { getSettingsReadContext, assertSettingsReadContext } from './readContext.js';
import { inspectCoreSettingsForSnapshot } from './readers/coreRuntime.js';
import { inspectPreferenceSettingsForSnapshot } from './readers/preferences.js';
import { inspectInteractionSettings } from './readers/interaction.js';
import { inspectDynamicSettingsCollections } from './readers/collections.js';
import { getSettingsPublicIdentifiers } from './publicIdentifiers.js';
import { readKnownWorkspaces } from './readKnownWorkspaces.js';
import { projectSettingsSnapshotV2 } from './snapshotProjectionV2.js';
import type { ReadonlySettingsInspection } from './readTypes.js';

export function collectSettingsInspection(readers: readonly (() => ReadonlySettingsInspection)[], assertCurrent: () => void): ReadonlySettingsInspection {
  const combined: ReadonlySettingsInspection = { fields: {}, collections: {} };
  for (const read of readers) {
    assertCurrent();
    const part = read();
    assertCurrent();
    for (const [id, value] of Object.entries(part.fields)) {
      if (Object.hasOwn(combined.fields, id)) throw new Error('DUPLICATE_SETTINGS_FIELD_READER');
      combined.fields[id] = value;
    }
    for (const [id, value] of Object.entries(part.collections ?? {})) {
      if (Object.hasOwn(combined.collections!, id)) throw new Error('DUPLICATE_SETTINGS_COLLECTION_READER');
      combined.collections![id] = value;
    }
  }
  assertCurrent();
  return combined;
}

export function readSettingsSnapshotV2() {
  const context = getSettingsReadContext();
  if (!context || context.mode === 'signed-out') throw new Error('SETTINGS_OWNER_CHANGED');
  const assertCurrent = () => assertSettingsReadContext(context);
  const accountFingerprint = context.isAuthenticated
    ? officialAccountFingerprint(CURRENT_CINDY_REGION, context.dataOwnerId) : null;
  const inspection = collectSettingsInspection([
    () => inspectPreferenceSettingsForSnapshot(context.platform),
    inspectCoreSettingsForSnapshot,
    () => inspectInteractionSettings({ ...context, ownerId: context.dataOwnerId, mode: context.mode as 'local' | 'cloud', officialAccountFingerprint: accountFingerprint }),
    () => inspectDynamicSettingsCollections({ ownerRoot: context.ownerRoot, ownerId: context.dataOwnerId, ownerGeneration: context.generation,
      mode: context.mode as 'local' | 'cloud', ...readKnownWorkspaces() }),
  ], assertCurrent);
  const result = projectSettingsSnapshotV2(inspection, getSettingsPublicIdentifiers());
  assertCurrent();
  return result;
}
