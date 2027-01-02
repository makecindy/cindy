import { isRewritableText } from './rewritableText.js';

export class SkillMdEncodingError extends Error {
  constructor() {
    super('SKILL.md is not valid UTF-8 text; convert it to UTF-8 first');
  }
}

export function assertRewritableSkillMd(bytes: Buffer): void {
  if (!isRewritableText(bytes)) throw new SkillMdEncodingError();
}
