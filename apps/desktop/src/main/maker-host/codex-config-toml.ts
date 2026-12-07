import { parse } from 'smol-toml';

export function parseCodexConfigToml(text: string) {
  return parse(text.replace(/^\uFEFF/, ''));
}
