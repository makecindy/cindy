export type RedactionCategory =
  | 'api-key'
  | 'bearer'
  | 'jwt'
  | 'generic-secret'
  | 'home-path'
  | 'internal-address'
  | 'email';

export interface RedactionResult {
  text: string;
  hitCount: number;
  categories: RedactionCategory[];
}

const marker = (category: RedactionCategory): string => `[REDACTED:${category}]`;

function looksLikeCode(value: string): boolean {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+(?:\([^)]*\))?[,;]?$/.test(value)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)[,;]?$/.test(value)) return true;
  if (/^(?:\$\{[^}]*\}|\{\{[^}]*\}\}|<[^>]*>|%[^%]+%)[,;]?$/.test(value)) return true;
  if (value.startsWith('[REDACTED:')) return true;
  return false;
}

export function redactSensitive(input: string): RedactionResult {
  if (!input) return { text: input, hitCount: 0, categories: [] };
  let text = input;
  let hitCount = 0;
  const categories = new Set<RedactionCategory>();
  const hit = (category: RedactionCategory): void => {
    hitCount += 1;
    categories.add(category);
  };

  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[opusr]_[A-Za-z0-9]{20,}|xox[abps]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
    () => {
      hit('api-key');
      return marker('api-key');
    },
  );

  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, (_m, prefix: string) => {
    hit('bearer');
    return `${prefix}${marker('bearer')}`;
  });

  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    () => {
      hit('jwt');
      return marker('jwt');
    },
  );

  text = text.replace(
    /\b((?:(?:[A-Za-z0-9]+)[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret(?:[_-]?(?:access[_-]?key|key))?|password|passwd|token)(?:[_-][A-Za-z0-9]+)*\s*[:=]\s*)(["']?)([^\s"'<>`]{8,})\2/gi,
    (m, prefix: string, quote: string, value: string) => {
      if (looksLikeCode(value)) return m;
      hit('generic-secret');
      return `${prefix}${quote}${marker('generic-secret')}${quote}`;
    },
  );

  text = text.replace(
    /(?:\/(?:Users|home)|[A-Za-z]:[\\/]Users)[\\/](?:[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)?(?=[\\/])|[A-Za-z0-9._-]+)/g,
    () => {
      hit('home-path');
      return '~';
    },
  );

  text = text.replace(
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.(?:internal|corp|intranet))(?::\d+)?\b/g,
    () => {
      hit('internal-address');
      return marker('internal-address');
    },
  );

  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, () => {
    hit('email');
    return marker('email');
  });

  return { text, hitCount, categories: [...categories] };
}
