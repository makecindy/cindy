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
