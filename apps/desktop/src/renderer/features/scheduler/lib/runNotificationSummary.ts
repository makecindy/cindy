import type { ScheduleRun } from '@cindy/maker-scheduler';
import { getCrossLocaleString } from '@/i18n/crossLocale';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';

const notificationLines = new Set<string>();
for (const locale of SUPPORTED_LOCALES) {
  const copy = (key: string) => getCrossLocaleString(locale, 'scheduler.runNotification.' + key);
  for (const name of ['feishu', 'wecom']) {
    const channel = copy(name);
    if (!channel) continue;
    const unknown = copy('unknown')?.replaceAll('{{channel}}', channel);
    if (unknown) notificationLines.add(unknown);
    const failed = copy('failed')?.replaceAll('{{channel}}', channel);
    if (!failed) continue;
    for (const key of ['NO_OWNER', 'CONNECTION', 'OFF', 'FAILED', 'code']) {
      const reason = copy(key)?.replace('{{code}}', '0');
      if (reason) notificationLines.add(failed.replace('{{reason}}', reason));
    }
  }
}

export function runNotificationSummary(run: ScheduleRun): string | undefined {
  if (run.status !== 'success' || !run.resultText) return;
  const index = Number(run.feishuNeedsConfirmation !== undefined) + Number(run.groupNeedsConfirmation !== undefined);
  const block = run.resultText.split('\n\n', index + 1)[index];
  if (!block || block.length > 1024) return;
  const lines = block.split('\n');
  if (lines.length <= 4 && lines.every(line => notificationLines.has(line.replace(/-?\d{1,12}(?!\d)/, '0')))) {
    return block;
  }
}
