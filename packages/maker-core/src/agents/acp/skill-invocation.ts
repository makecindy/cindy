import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import type { ListAgentSkillsResult } from '../../types/palette.js';
import type { PluginEngineBriefingSkill } from './briefing.js';

export function formatPluginEngineAgentSkills(
  skills: readonly PluginEngineBriefingSkill[],
): ListAgentSkillsResult {
  return {
    skills: skills.flatMap((skill) => skill.path ? [{
      kind: 'agent-skill' as const,
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      source: 'skill' as const,
      path: skill.path,
      scope: skill.scope ?? 'user',
      enabled: true,
    }] : []),
  };
}

export async function expandMessageContentSlashInvocation<
  T extends string | ReadonlyArray<{ type: string; text?: string }>,
>(
  content: T,
  expand: (text: string) => Promise<string | null>,
): Promise<T> {
  if (typeof content === 'string') {
    if (!content.trimStart().startsWith('/')) return content;
    const expanded = await expand(content);
    return (expanded ?? content) as T;
  }
  const opening = content.findIndex((block) => block.type === 'text');
  const openingBlock = opening >= 0 ? content[opening] : undefined;
  if (!openingBlock || typeof openingBlock.text !== 'string' || !openingBlock.text.trimStart().startsWith('/')) {
    return content;
  }
  const expanded = await expand(openingBlock.text);
  if (expanded === null) return content;
  return content.map((block, index) => (
    index === opening ? { ...block, text: expanded } : block
  )) as unknown as T;
}
const MAX_SKILL_FILE_BYTES = 512 * 1024;

const RUNTIME_PREFIX_RE = /^(?:skill|cindy|cindy-plugin-[^\s:/]+):(?=\S+$)/i;

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

export function findInvokedSkill(
  text: string,
  skills: readonly PluginEngineBriefingSkill[],
): { skill: PluginEngineBriefingSkill; args: string } | undefined {
  const leading = leadingSlashInvocation(text);
  if (!leading) return undefined;
  const candidates = [leading.name];
  const prefix = RUNTIME_PREFIX_RE.exec(leading.name)?.[0];
  if (prefix) candidates.push(leading.name.slice(prefix.length));
  for (const name of candidates) {
    const wanted = name.toLowerCase();
    const skill = skills.find((item) => item.path && item.name.trim().toLowerCase() === wanted);
    if (skill) return { skill, args: text.slice(leading.end).trim() };
  }
  for (const name of candidates) {
    const wanted = name.toLowerCase();
    const skill = skills.find((item) => item.path && item.aliases?.some((alias) => alias.trim().toLowerCase() === wanted));
    if (skill) return { skill, args: text.slice(leading.end).trim() };
  }
  return undefined;
}

async function readSkillBody(file: string): Promise<string | null> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) return null;
    const body = (await handle.readFile('utf8')).replace(FRONTMATTER_RE, '').trim();
    return body || null;
  } finally {
    await handle.close();
  }
}

export async function expandPluginEngineSkillInvocation(
  text: string,
  listSkills: () => Promise<readonly PluginEngineBriefingSkill[]>,
  onError?: (message: string) => void,
): Promise<string | null> {
  if (!leadingSlashInvocation(text)) return null;
  try {
    const hit = findInvokedSkill(text, await listSkills());
    if (!hit?.skill.path) return null;
    const location = hit.skill.path;
    const body = await readSkillBody(location);
    if (!body) return null;
    const block = `<skill name="${hit.skill.name.trim()}" location="${location}">\nReferences are relative to ${dirname(location)}.\n\n${body}\n</skill>`;
    return hit.args ? `${block}\n\n${hit.args}` : block;
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}
