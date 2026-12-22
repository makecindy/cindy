type TFunc = (key: string, options?: Record<string, unknown>) => string;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function tr(t: TFunc | undefined, key: string, fallback: string, options?: Record<string, unknown>): string {
  const value = t ? t(key, options) : '';
  return value && value !== key ? value : fallback;
}

export function formatSidebarTime(iso: string | undefined, t?: TFunc, now: Date = new Date()): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';

  const diffMs = Math.max(0, now.getTime() - ms);
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  const weekMs = 7 * dayMs;
  const monthMs = 30 * dayMs;
  const yearMs = 365 * dayMs;

  if (diffMs < minuteMs) return tr(t, 'ccAgent.time.relative.now', 'now');
  if (diffMs < hourMs) {
    const count = Math.max(1, Math.floor(diffMs / minuteMs));
    return tr(t, 'ccAgent.time.relative.minute', `${count}m`, { count });
  }
  if (diffMs < dayMs) {
    const count = Math.max(1, Math.floor(diffMs / hourMs));
    return tr(t, 'ccAgent.time.relative.hour', `${count}h`, { count });
  }
  if (diffMs < weekMs) {
    const count = Math.max(1, Math.floor(diffMs / dayMs));
    return tr(t, 'ccAgent.time.relative.day', `${count}d`, { count });
  }
  if (diffMs < monthMs) {
    const count = Math.max(1, Math.floor(diffMs / weekMs));
    return tr(t, 'ccAgent.time.relative.week', `${count}w`, { count });
  }
  if (diffMs < yearMs) {
    const count = Math.max(1, Math.floor(diffMs / monthMs));
    return tr(t, 'ccAgent.time.relative.month', `${count}mo`, { count });
  }
  const count = Math.max(1, Math.floor(diffMs / yearMs));
  return tr(t, 'ccAgent.time.relative.year', `${count}y`, { count });
}

export function formatSidebarFutureTime(ms: number | undefined, t?: TFunc, now: Date = new Date()): string {
  if (!ms) return '';
  if (!Number.isFinite(ms)) return '';

  const diffMs = ms - now.getTime();
  if (diffMs <= 0) return '';
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  const weekMs = 7 * dayMs;
  const monthMs = 30 * dayMs;
  const yearMs = 365 * dayMs;

  if (diffMs < minuteMs) {
    const count = Math.max(1, Math.ceil(Math.max(0, diffMs) / 1000));
    return tr(t, 'ccAgent.time.future.second', `in ${count}s`, { count });
  }
  if (diffMs < hourMs) {
    const count = Math.max(1, Math.floor(diffMs / minuteMs));
    return tr(t, 'ccAgent.time.future.minute', `in ${count}m`, { count });
  }
  if (diffMs < dayMs) {
    const count = Math.max(1, Math.floor(diffMs / hourMs));
    return tr(t, 'ccAgent.time.future.hour', `in ${count}h`, { count });
  }
  if (diffMs < weekMs) {
    const count = Math.max(1, Math.floor(diffMs / dayMs));
    return tr(t, 'ccAgent.time.future.day', `in ${count}d`, { count });
  }
  if (diffMs < monthMs) {
    const count = Math.max(1, Math.floor(diffMs / weekMs));
    return tr(t, 'ccAgent.time.future.week', `in ${count}w`, { count });
  }
  if (diffMs < yearMs) {
    const count = Math.max(1, Math.floor(diffMs / monthMs));
    return tr(t, 'ccAgent.time.future.month', `in ${count}mo`, { count });
  }
  const count = Math.max(1, Math.floor(diffMs / yearMs));
  return tr(t, 'ccAgent.time.future.year', `in ${count}y`, { count });
}

export function formatSidebarTimeAbsolute(iso: string | undefined): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
