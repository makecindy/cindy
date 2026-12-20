export const recapThemes = [
  'story',
  'mountains',
  'orbit',
  'train',
  'vinyl',
  'pulse',
  'prism',
  'lanterns',
] as const;
export type RecapTheme = (typeof recapThemes)[number];

export function recapSeason(date: Date): number | null {
  const month = date.getMonth();
  if (month === 11 && date.getDate() >= 15) return date.getFullYear();
  if (month === 0 && date.getDate() <= 7) return date.getFullYear() - 1;
  return null;
}
