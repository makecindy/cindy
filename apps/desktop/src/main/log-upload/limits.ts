import { LOG_RETENTION_DAYS } from '../../shared/logRetention';

export const MAX_LOOKBACK_DAYS_DEFAULT = 2;

export const MAX_LOOKBACK_DAYS_CAP = LOG_RETENTION_DAYS;

export const MAX_BYTES_PER_FILE = 8 * 1024 * 1024;

export const MAX_BYTES_TOTAL = 24 * 1024 * 1024;

export const MAX_RECORDS = 4000;

export const MAX_MSG_CHARS = 2000;

export const ANCHOR_PRE_ROLL_MS = 2 * 60 * 1000;

export const YIELD_EVERY_LINES = 2000;

export const MAX_LOGS_PER_BATCH = 500;

export const MAX_BATCH_BYTES = 1024 * 1024;

export const BATCH_TIMEOUT_MS = 20_000;

export const AUTO_UPLOAD_MIN_INTERVAL_MS = 5 * 60 * 1000;
