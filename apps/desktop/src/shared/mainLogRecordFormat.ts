export const MAIN_LOG_RECORD_HEAD_RE =
  /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2})\] \[(TRACE|DEBUG|INFO |WARN |ERROR|FATAL)\] \[([^\]]*)\] /;

export const RECORD_FORMAT_SENTINEL_SCOPE = 'logger';

export const RECORD_FORMAT_SENTINEL_MSG = '#cindy-log-format:2';

export function escapeMainLogContinuationLines(msg: string): string {
  if (!msg.includes('\n')) return msg;
  return msg.replace(/\n/g, '\n ');
}
