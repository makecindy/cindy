import type { YearRecap } from './yearRecap';

export const LETTER_MS = 6500;

export const letterPersonas = [
  'first',
  'free',
  'steady',
  'companion',
  'explorer',
  'everyday',
] as const;
export type LetterPersona = (typeof letterPersonas)[number];

export interface RecapLetter {
  title: string;
  keyword: string;
  description: string;
  lines: string[];
  closing: string;
  sign: string;
}

export interface LetterWords {
  letterTitle: string;
  letterSign: string;
  letterClosing: string;
  letterPresence: string;
  letterPeak: string;
  letterThanks: string;
  letterFirst: string;
  letterFirstDesc: string;
  letterFree: string;
  letterFreeDesc: string;
  letterSteady: string;
  letterSteadyDesc: string;
  letterCompanion: string;
  letterCompanionDesc: string;
  letterExplorer: string;
  letterExplorerDesc: string;
  letterEveryday: string;
  letterEverydayDesc: string;
}

export function letterPersona(data: Pick<YearRecap, 'days' | 'streak' | 'story'>): LetterPersona {
  const days = data.days.length;
  if (days === 1) return 'first';
  if (days <= 7) return 'free';
  if (data.streak.length >= 14) return 'steady';
  if (days >= 60) return 'companion';
  if ((data.story?.models.length ?? 0) >= 5) return 'explorer';
  return 'everyday';
}

function fill(template: string, values: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

export function buildYearLetter(
  data: Pick<YearRecap, 'days' | 'streak' | 'story' | 'peak'>,
  words: LetterWords,
  language: string,
): RecapLetter {
  const persona = letterPersona(data);
  const dates = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const days = new Intl.NumberFormat(language, { style: 'unit', unit: 'day', unitDisplay: 'long' })
    .format(data.days.length)
    .replace(/(\d)(天|日|일)/u, '$1 $2');
  const values = {
    days,
    models: new Intl.NumberFormat(language).format(data.story?.models.length ?? 0),
    date: dates.format(new Date(data.peak.day)),
  };
  const personas: Record<LetterPersona, [string, string]> = {
    first: [words.letterFirst, words.letterFirstDesc],
    free: [words.letterFree, words.letterFreeDesc],
    steady: [words.letterSteady, words.letterSteadyDesc],
    companion: [words.letterCompanion, words.letterCompanionDesc],
    explorer: [words.letterExplorer, words.letterExplorerDesc],
    everyday: [words.letterEveryday, words.letterEverydayDesc],
  };
  const [keyword, description] = personas[persona];
  return {
    title: words.letterTitle,
    keyword: fill(keyword, values),
    description: fill(description, values),
    lines: [
      fill(words.letterPresence, values),
      fill(words.letterPeak, values),
      fill(words.letterThanks, values),
    ],
    closing: words.letterClosing,
    sign: words.letterSign,
  };
}
