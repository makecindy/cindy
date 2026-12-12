import { setTransportTextResolver } from '@cindy/im';

import { imText } from './shared/imText';

export function resolveTransportText(
  key: string,
  vars?: Record<string, string | number>,
): string | null {
  const text = imText(key, vars);
  return text === key ? null : text;
}

setTransportTextResolver(resolveTransportText);
