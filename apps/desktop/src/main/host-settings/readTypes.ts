export type ReadonlySettingSource = 'default' | 'override' | 'unknown';
export type ReadonlySettingUnavailableStatus =
  | 'unavailable'
  | 'unreadable'
  | 'unsupported'
  | 'migrationPending'
  | 'private';

export type ReadonlySettingInspection =
  | { status: 'value'; value: unknown; source: ReadonlySettingSource }
  | { status: ReadonlySettingUnavailableStatus };

export interface ReadonlyCollectionEntry {
  key: string;
  fields: Record<string, ReadonlySettingInspection>;
}

export type ReadonlyCollectionInspection =
  | {
    status: 'value';
    entries: ReadonlyCollectionEntry[];
    total: number | null;
    complete: boolean;
  }
  | { status: ReadonlySettingUnavailableStatus };

export interface ReadonlySettingsInspection {
  fields: Record<string, ReadonlySettingInspection>;
  collections?: Record<string, ReadonlyCollectionInspection>;
}

export function inspectedValue(value: unknown, source: ReadonlySettingSource): ReadonlySettingInspection {
  return { status: 'value', value, source };
}
