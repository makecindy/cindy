import { createRequire } from 'node:module';

let sdk: typeof import('discord.js') | undefined;

export function loadDiscord() {
  return sdk ??= createRequire(typeof __filename === 'string' ? __filename : import.meta.url)('discord.js') as typeof import('discord.js');
}
