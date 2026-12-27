import { isUtf8 } from 'node:buffer';

export function isRewritableSkillMd(bytes: Buffer): boolean {
  return isUtf8(bytes) && !bytes.includes(0);
}

export class SkillMdEncodingError extends Error {
  constructor() {
    super('SKILL.md is not valid UTF-8 text; convert it to UTF-8 first');
  }
}

export function assertRewritableSkillMd(bytes: Buffer): void {
  if (!isRewritableSkillMd(bytes)) throw new SkillMdEncodingError();
}
