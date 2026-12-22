export const BOT_GENDERS = ['female', 'male', 'neutral'] as const;

export type BotGender = (typeof BOT_GENDERS)[number];

export function normalizeBotGender(value: unknown): BotGender {
  return value === 'female' || value === 'male' ? value : 'neutral';
}

export function botPronoun(gender: BotGender, displayName: string): string {
  if (gender === 'female') return '她';
  if (gender === 'male') return '他';
  return padLatin(displayName.trim()) || '这位伙伴';
}

function padLatin(name: string): string {
  if (!name) return name;
  const cjk = /[㐀-鿿぀-ヿ가-힯]/;
  const head = cjk.test(name[0]!) ? '' : ' ';
  const tail = cjk.test(name[name.length - 1]!) ? '' : ' ';
  return `${head}${name}${tail}`;
}
