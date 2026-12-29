import { MY_ISSUES_REPOSITORY } from '../../shared/myIssues.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';

const CONNECT_FAILURE_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);
const CONNECT_FAILURE_TEXT =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED)\b/;
const INTERRUPTED_TEXT = /ECONNRESET|ETIMEDOUT|ERR_CONNECTION_RESET|socket hang up|timed? ?out|超时|中断/i;
const HTTP_STATUS_TEXT = /\bHTTP\s*(\d{3})\b/i;
const RETRY_ADVICE_TEXT = /重试|再试|retry|try again/i;

export function readCreatedIssue(number: unknown, url: unknown): { number: number; url: string } | null {
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return null;
  const { owner, repo } = MY_ISSUES_REPOSITORY;
  if (typeof url !== 'string' || /\s/.test(url)) return null;
  const target = url.split(/[?#]/, 1)[0]!.replace(/\/+$/, '').toLowerCase();
  const issuePath = `${owner}/${repo}/issues/${number}`.toLowerCase();
  if (target !== `https://github.com/${issuePath}` && target !== `https://api.github.com/repos/${issuePath}`) return null;
  return { number, url };
}

export function isRejectedStatus(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500;
}

export function readTransportCode(err: unknown): string {
  if (err && typeof err === 'object' && 'transportCode' in err) {
    const { transportCode } = err as { transportCode?: unknown };
    if (typeof transportCode === 'string') return transportCode;
  }
  const aborted = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
  return extractSafeTransportErrorCode(err, { aborted });
}

export function isConnectFailure(transportCode: string, message: string): boolean {
  if (transportCode !== 'UNKNOWN') return CONNECT_FAILURE_CODES.has(transportCode);
  return CONNECT_FAILURE_TEXT.test(message) && !INTERRUPTED_TEXT.test(message);
}

export function isDefiniteFailureText(message: string): boolean {
  const status = HTTP_STATUS_TEXT.exec(message)?.[1];
  return status ? isRejectedStatus(Number(status)) : isConnectFailure('UNKNOWN', message);
}

export function uncertainSubmitMessage(detail: string): string {
  const guidance =
    'issue 提交结果不确定,可能已经创建。不要直接重试,请先如实告知用户,由用户到 GitHub 查看是否已创建后再决定是否重试。';
  return RETRY_ADVICE_TEXT.test(detail) ? guidance : `${guidance}原因: ${detail}`;
}
