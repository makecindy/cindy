import { STATUS_VALUES, type StatusFilter } from './statusFilter';

const STORAGE_KEY = 'xdt:scheduler.statusFilter';

const DEFAULT_STATUS_FILTER: StatusFilter = 'all';

export function loadStatusFilter(): StatusFilter {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return STATUS_VALUES.includes(raw as StatusFilter)
      ? (raw as StatusFilter)
      : DEFAULT_STATUS_FILTER;
  } catch {
    return DEFAULT_STATUS_FILTER;
  }
}

export function persistStatusFilter(value: StatusFilter): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, value);
  } catch {
  }
}
