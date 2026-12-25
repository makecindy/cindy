import { i18n } from '@/i18n';

export function formatLocalizedDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
  return formatLocalizedSeconds(totalSec);
}

export function formatLocalizedSeconds(
  seconds: number,
  { alwaysShowSeconds = false }: { alwaysShowSeconds?: boolean } = {},
): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (safe >= 86_400) {
    const days = Math.floor(safe / 86_400);
    const hours = Math.floor((safe % 86_400) / 3_600);
    const minutes = Math.floor((safe % 3_600) / 60);
    return i18n.t('message.renderer.durationDaysHoursMinutes', { days, hours, minutes });
  }
  if (safe >= 3_600) {
    const hours = Math.floor(safe / 3_600);
    const minutes = Math.floor((safe % 3_600) / 60);
    return i18n.t('message.renderer.durationHoursMinutes', { hours, minutes });
  }
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  if (minutes === 0) return i18n.t('message.renderer.durationSeconds', { seconds: rest });
  if (rest === 0 && !alwaysShowSeconds) return i18n.t('message.renderer.durationMinutes', { minutes });
  return i18n.t('message.renderer.durationMinutesSeconds', { minutes, seconds: rest });
}

export function formatVoiceRecordingTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}
