import { parse } from 'smol-toml';

export function parseCodexConfigToml(text: string) {
  const body = text.replace(/^﻿/, '');
  if (body.startsWith('﻿')) {
    throw new Error('Invalid TOML document: repeated byte order mark');
  }
  return parse(body);
}
