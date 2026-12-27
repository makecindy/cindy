import path from 'node:path';

export const isHomePath = (value: string) => value === '~' || value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'));
export const expandHome = (home: string, value: string) => value === '~' ? home : path.join(home, value.slice(2));
