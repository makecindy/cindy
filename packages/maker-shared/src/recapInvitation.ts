export const RECAP_SUMMARY_SCOPE = 'recap:summary';

export function recapSeason(date: Date): number | null {
  const month = date.getMonth();
  if (month === 11 && date.getDate() >= 15) return date.getFullYear();
  if (month === 0 && date.getDate() <= 7) return date.getFullYear() - 1;
  return null;
}

export function canInviteToRecap(activeDaysInYear: number): boolean {
  return activeDaysInYear >= 7;
}
