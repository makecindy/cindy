import { createHash } from 'node:crypto';

import { parseFrontmatterDocument } from '@cindy/frontmatter';

import { parseAndValidateFrontmatter } from '../skillhub/frontmatterValidation';
import { isIgnoredSkillPackagePath } from '../skillhub/packageIgnore';
import { redactSensitive } from './redaction';

export const REFERENCE_DIR_NAME = '_reference';

export const PROPOSAL_NOISE_ENTRIES: ReadonlySet<string> = new Set([
  '.claude',
  '.agents',
  '.codex',
  '.git',
  'node_modules',
  'CLAUDE.md',
  'AGENTS.md',
  '.DS_Store',
  REFERENCE_DIR_NAME,
]);

export function computeProposalFingerprint(files: ProposalFile[]): string {
  return `v2:${hashProposal(files, false)}`;
}

export function computeLegacyProposalFingerprint(files: ProposalFile[]): string {
  return hashProposal(files, true);
}

function hashProposal(files: ProposalFile[], legacy: boolean): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    h.update(f.relPath);
    h.update('\0');
    h.update(String(f.size));
    h.update('\0');
    if (legacy) {
      h.update(f.text ?? `binary:${f.contentHash ?? '<unhashed>'}`);
    } else {
      h.update(f.contentHash ?? f.text ?? '<unhashed>');
      h.update(f.executable ? '\0x' : '\0-');
    }
    h.update('\0');
  }
  return h.digest('hex');
}

export function isExcludedProposalPath(relPath: string): boolean {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.some((p) => PROPOSAL_NOISE_ENTRIES.has(p))) return true;
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (isIgnoredSkillPackagePath(prefix)) return true;
  }
  return false;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;

export const MAX_PROPOSAL_FILES = 200;
export const MAX_PROPOSAL_TOTAL_BYTES = 20 * 1024 * 1024;

export interface ProposalFile {
  relPath: string;
  size: number;
  text: string | null;
  contentHash?: string;
  executable?: boolean;
}

export interface ProposalInput {
  dirName: string;
  files: ProposalFile[];
  violations?: string[];
}

export type ProposalValidation =
  | {
      ok: true;
      skillName: string;
      needsRename: boolean;
      redactionWarnings: string[];
    }
  | { ok: false; reason: string };

export function validateProposal(input: ProposalInput): ProposalValidation {
  if (input.violations && input.violations.length > 0) {
    return {
      ok: false,
      reason: `proposal contains non-regular filesystem entries (symlinks etc.): ${input.violations.slice(0, 5).join(', ')}`,
    };
  }
  const skillMd = input.files.find((f) => f.relPath === 'SKILL.md');
  if (!skillMd) {
    return { ok: false, reason: 'SKILL.md missing in proposal directory' };
  }
  if (skillMd.text == null) {
    return { ok: false, reason: 'SKILL.md is not readable as text' };
  }

  const { issues } = parseAndValidateFrontmatter(skillMd.text, 'skill');
  if (issues.length > 0) {
    const detail = issues.map((i) => `${i.field}: ${i.message}`).join('; ');
    return { ok: false, reason: `SKILL.md frontmatter invalid — ${detail}` };
  }

  let skillName = '';
  try {
    const parsed = parseFrontmatterDocument(skillMd.text);
    skillName = String((parsed.data as Record<string, unknown>).name ?? '').trim();
  } catch {
    return { ok: false, reason: 'SKILL.md frontmatter unparseable' };
  }
  if (!SKILL_NAME_RE.test(skillName)) {
    return {
      ok: false,
      reason: `frontmatter name "${skillName}" invalid — expected lowercase [a-z0-9-], starting with a letter or digit`,
    };
  }

  if (input.files.length > MAX_PROPOSAL_FILES) {
    return { ok: false, reason: `too many files: ${input.files.length} (limit ${MAX_PROPOSAL_FILES})` };
  }
  const totalBytes = input.files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > MAX_PROPOSAL_TOTAL_BYTES) {
    return { ok: false, reason: `proposal too large: ${totalBytes} bytes (limit ${MAX_PROPOSAL_TOTAL_BYTES})` };
  }

  const warnings = new Set<string>();
  for (const f of input.files) {
    if (f.text == null) continue;
    const r = redactSensitive(f.text);
    for (const c of r.categories) warnings.add(c);
  }

  return {
    ok: true,
    skillName,
    needsRename: input.dirName !== skillName,
    redactionWarnings: [...warnings],
  };
}
