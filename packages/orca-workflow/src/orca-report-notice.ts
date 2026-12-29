import { formatAgentMessage } from './orca-bridge-mcp.js';

export const ORCA_REPORT_NOTICE_MIN_CHARS = 1000;
export const ORCA_REPORT_SUMMARY_MAX_CHARS = 300;
export const ORCA_REPORT_PAGE_CHARS = 16_000;

export type OrcaReportOutcome = 'done' | 'failed' | 'blocked';
export const ORCA_REPORT_OUTCOMES: readonly OrcaReportOutcome[] = ['done', 'failed', 'blocked'];

const HEAD_CHARS = 100;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function orcaReportCharCount(raw: string): number {
  return Array.from(raw).length;
}

export function shouldSendOrcaReportNotice(raw: string): boolean {
  return orcaReportCharCount(raw) > ORCA_REPORT_NOTICE_MIN_CHARS;
}

export function orcaReportFallbackSummary(raw: string): string {
  const chars = Array.from(collapse(raw));
  if (chars.length <= ORCA_REPORT_SUMMARY_MAX_CHARS) return chars.join('');
  const tail = ORCA_REPORT_SUMMARY_MAX_CHARS - HEAD_CHARS - 3;
  return `${chars.slice(0, HEAD_CHARS).join('')} … ${chars.slice(chars.length - tail).join('')}`;
}

export function normalizeOrcaReportSummary(summary: unknown): string | undefined {
  if (typeof summary !== 'string') return undefined;
  const chars = Array.from(collapse(summary));
  if (chars.length === 0) return undefined;
  return chars.length <= ORCA_REPORT_SUMMARY_MAX_CHARS
    ? chars.join('')
    : `${chars.slice(0, ORCA_REPORT_SUMMARY_MAX_CHARS - 1).join('')}…`;
}

export function normalizeOrcaReportOutcome(outcome: unknown): OrcaReportOutcome | undefined {
  return ORCA_REPORT_OUTCOMES.includes(outcome as OrcaReportOutcome) ? outcome as OrcaReportOutcome : undefined;
}

export function safeOrcaReportId(reportId: string): string {
  return reportId.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 128);
}

export interface OrcaReportNoticeParams {
  rawContent: string;
  reportId: string;
  workerId?: string;
  workerRole?: string;
  summary?: string;
  outcome?: OrcaReportOutcome;
}

export function formatOrcaReportNotice(params: OrcaReportNoticeParams): string {
  return formatAgentMessage('worker', formatOrcaReportNoticeBody(params), params.workerId, params.workerRole);
}

export function formatOrcaReportNoticeBody(params: Omit<OrcaReportNoticeParams, 'workerId' | 'workerRole'>): string {
  const id = safeOrcaReportId(params.reportId);
  const summary = normalizeOrcaReportSummary(params.summary) ?? orcaReportFallbackSummary(params.rawContent);
  const body = [
    `(Long report, ${orcaReportCharCount(params.rawContent)} chars, report_id "${id}". Only this notice is in your context; the user still sees the full text.)`,
    ...(params.outcome ? [`Outcome: ${params.outcome}`] : []),
    `Summary: ${summary}`,
    `Read the full text with read_report(report_id: "${id}") only when the summary is not enough. When assigning follow-up work, cite the report_id instead of restating the report.`,
  ].join('\n');
  return body;
}
