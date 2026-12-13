export interface MarketCategory {
  slug: string;
  name: string;
  count: number;
  myCount: number;
  source?: 'platform';
  children?: MarketCategory[];
}

export const CATEGORY_ALL = 'all' as const;
