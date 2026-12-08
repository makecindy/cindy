import type { MakerVendor } from './ccAgent.types';

export const SELECTABLE_VENDORS = ['cc', 'codex', 'pi'] as const satisfies readonly MakerVendor[];

export type SelectableVendor = (typeof SELECTABLE_VENDORS)[number];

export function isSelectableVendor(value: unknown): value is SelectableVendor {
  return typeof value === 'string' && (SELECTABLE_VENDORS as readonly string[]).includes(value);
}
