export const VIDEO_BUDGET_EXCEEDED = {
  code: 'VIDEO_BUDGET_EXCEEDED',
  message: '视频生成额度不足。正在生成的视频结算后会释放占用的额度，请等待结算后再试。',
} as const;

export function isVideoBudgetExceeded(status: number, response: Buffer): boolean {
  if (status !== 429) return false;
  try {
    const body = JSON.parse(response.toString('utf8')) as { error?: { type?: unknown } } | null;
    return body?.error?.type === 'budget_exceeded';
  } catch {
    return false;
  }
}
