import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, renameSync } from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { canonicalJson, COMPANION_VALUE_MAX_BYTES } from '../companion-cloud/uploader.js';
import { isRewritableText } from '../utils/rewritableText.js';
import { BOT_SKILL_MAX_BODY_BYTES, parseBotSkillFile, withBotSkillWrite } from './botSkillStore.js';
import { PROJECT_SETTINGS_GUIDE, PROJECT_SETTINGS_PATH, isStandardProjectSkill } from './botProjectSettingsGuide.js';
import { GROUP_REQUEST_GUIDANCE, GROUP_TEAMMATE_PROJECT_GUIDANCE } from './groupCollaborationSkillContent.js';
import { readWorkspaceText } from './workspaceTextFile.js';
import { trackManualTeammateWrite } from './memoryTidyWriteActivityCore.js';

export const TEAMMATE_TEMPLATE_VERSION = 16;
export const TEAMMATE_TEMPLATE_RECORD = path.join('.cindy', 'template.json');
const PENDING_DIR = path.join('.cindy', 'template');

export const OWN_RULES_HEADING = '## Your own rules';
const ownRulesIntro = (role: 'user' | 'owner') => `Rules the ${role} asked for, or that you settled with the ${role}, go in this section. They take precedence over the standard text above. Cindy replaces everything above this section when it updates the standard and keeps this section as it is.`;
const LEGACY_OWN_RULES_INTRO = ownRulesIntro('owner');
const CHANGES_NOTE = 'Changes made to an earlier version of this skill\'s standard, kept when Cindy updated it. Lines starting with + were added and lines starting with - removed; the other lines are that earlier standard, showing where each change was made. Keep the intent of these changes, in the section they were made in, together with the standard above. You may rewrite what still applies as plain rules in this section and then remove this block.';
const HEADER_NOTE = 'Frontmatter lines from the earlier version of this skill that the updated header does not have (for example a changed standard field). Decide whether to put them back in the header above, then remove this block.';
const EARLIER_NOTE = 'This skill\'s earlier version, kept when Cindy took over its standard. Keep in this section, as plain rules, only what the user asked for that the standard above does not already say, then remove this block.';
function isLayeredFile(relative: string): boolean {
  const match = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(relative);
  return !!match && isStandardProjectSkill(match[1]);
}
const STANDARD_DIR = path.join('.cindy', 'template-standard');
export type ReadPreviousTemplate = (relative: string, sha256?: string) => Promise<string | null>;

const lf = (text: string) => text.replace(/\r\n?/g, '\n');

function ownRulesStart(text: string): number {
  let offset = 0;
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null; }
    else if (marker) fence = marker;
    else if (line.trim() === OWN_RULES_HEADING) return offset;
    offset += line.length + 1;
  }
  return -1;
}

function standardPart(text: string): { standard: string; own: string } {
  const at = ownRulesStart(text);
  if (at < 0) return { standard: text, own: '' };
  return { standard: text.slice(0, at), own: text.slice(at).replace(/^.*\n?/, '').trim() };
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const body = (text: string) => text.replace(FRONTMATTER, '').trim();

function fenced(language: string, text: string): string {
  const longest = Math.max(3, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function frontmatterFields(text: string): Map<string, string> {
  const match = FRONTMATTER.exec(text);
  const fields = new Map<string, string>();
  let key: string | null = null;
  for (const line of match ? match[1].split('\n') : []) {
    const top = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"-][^:]*?))\s*:(?:\s|$)/.exec(line);
    if (top) { key = top[1] ?? top[2]?.replace(/''/g, "'") ?? top[3].trim(); fields.set(key, line); }
    else if (key) fields.set(key, `${fields.get(key)}\n${line}`);
  }
  return fields;
}

function mergedHeader(next: string, current: string, previousStandard: string | null): string {
  const mine = frontmatterFields(current);
  const theirs = frontmatterFields(next);
  const before = previousStandard === null ? new Map<string, string>() : frontmatterFields(previousStandard);
  const added = [...mine].filter(([key, block]) => !theirs.has(key) && before.get(key) !== block).map(([, block]) => block);
  if (!added.length || !theirs.size) return next;
  return next.replace(/^(---\n[\s\S]*?)\n---\n/, (_all, head: string) => `${head}\n${added.join('\n')}\n---\n`);
}

const START_TASK_STEP = '3. Otherwise create one with `send_to_session` and no `target_session_id`: a short `title`, the `project_path`, and the brief as the message.';
const handoffBody = (standard: string) => body(standard).replace(
  START_TASK_STEP + ' Keep the engine and model unless the user asked for others.', START_TASK_STEP,
);

function layeredContent(rawCurrent: string, rawPrevious: string | null, next: string): string {
  const current = lf(rawCurrent);
  const previousStandard = rawPrevious === null ? null : lf(rawPrevious);
  const { standard, own } = standardPart(current);
  const mine = handoffBody(standard);
  const carried: string[] = [];
  if (previousStandard !== null) {
    const before = handoffBody(standardPart(previousStandard).standard);
    if (before !== mine) {
      const lines = createTwoFilesPatch('earlier standard', 'your version', `${before}\n`, `${mine}\n`, '', '', { context: 10_000 }).split('\n');
      const first = lines.findIndex(line => line.startsWith('@@'));
      const hunks = (first < 0 ? [] : lines.slice(first)).filter(line => line !== '\\ No newline at end of file').join('\n').trim();
      if (hunks) carried.push(`${CHANGES_NOTE}\n\n${fenced('diff', hunks)}`);
    }
  } else if (mine && mine !== body(standardPart(next).standard)) {
    carried.push(`${EARLIER_NOTE}\n\n${fenced('markdown', mine)}`);
  }
  const header = mergedHeader(next, current, previousStandard);
  const headerLines = (text: string | null) => new Set((text === null ? '' : FRONTMATTER.exec(text)?.[1] ?? '').split('\n').filter(line => line.trim()));
  const merged = headerLines(header);
  const started = headerLines(previousStandard);
  const leftover = [...headerLines(current)].filter(line => !merged.has(line) && !started.has(line));
  if (leftover.length) carried.push(`${HEADER_NOTE}\n\n${fenced('yaml', leftover.join('\n'))}`);
  const nextOwn = new Set(next.slice(standardPart(next).standard.length).split('\n').map(line => line.trim()).filter(Boolean));
  nextOwn.delete(OWN_RULES_HEADING);
  nextOwn.add(LEGACY_OWN_RULES_INTRO);
  const ownLines = own.split('\n');
  let first = 0;
  const isStandardIntro = (line: string) => !line || nextOwn.has(line);
  while (first < ownLines.length && isStandardIntro(ownLines[first].trim())) first++;
  const ownRules = ownLines.slice(first).join('\n').trim();
  const sections = [ownRules, ...carried].filter(Boolean);
  return sections.length ? `${header.trimEnd()}\n\n${sections.join('\n\n')}\n` : header;
}

export function importedStandardSkill(slug: string) {
  const relative = `.agents/skills/${slug}/SKILL.md`;
  if (!isLayeredFile(relative)) return undefined;
  const standard = teammateTemplateFiles('')[relative];
  return { standard, layer(source: string) {
    const content = layeredContent(source, null, standard);
    if (Buffer.byteLength(parseBotSkillFile(content).body) > BOT_SKILL_MAX_BODY_BYTES
      || Buffer.byteLength(canonicalJson({ slug, content, enabled: false })) > COMPANION_VALUE_MAX_BYTES)
      throw new Error('Imported standard skill exceeds portable skill size');
    return content;
  } };
}

const SETTINGS_ROUTE = 'For your own configuration, read `.cindy/settings/README.md`.';

const MEMORY_ROUTE = [
  '<!-- project-memory -->',
  '## Project memory',
  '',
  'Durable memory lives in `.cindy/memory/` as plain Markdown files (use your native file tools). Keep `MEMORY.md` concise (under ~2 KB): it is loaded at session start for key preferences, hard corrections, and brief pointers to topic notes. Put detailed background or project notes in separate `.md` files beside it—update existing notes before creating duplicates, and skip logs or transient progress.',
  '<!-- /project-memory -->',
  '',
].join('\n');

export const PROJECT_MEMORY_GUIDE = `# Project memory

Plain Markdown files that travel with this project—no special tool, database, or rigid format is required.

- **\`MEMORY.md\`** — compact always-loaded core summary (keep under ~2 KB): key user preferences, hard corrections/do-nots, and brief pointers to topic files.
- **Other \`*.md\` files** — detailed notes organized freely by topic (plain Markdown; existing \`type_slug.md\` files with YAML frontmatter remain fully compatible).
- Save only durable cross-session facts, preferences, or decisions—never transcripts, routine logs, or transient task progress.
- Search first and update an existing note instead of creating duplicates. Leave \`fts.db\`, \`meta.json\`, and hidden cache files alone.
`;

export interface TeammateTemplateRecord {
  version: number;
  files: Record<string, string>;
  pending?: string[];
}

export function teammateTemplateFiles(displayName: string): Record<string, string> {
  const name = displayName.trim() || 'This buddy';
  return {
    'CLAUDE.md': '@AGENTS.md\n',
    'AGENTS.md': [
      `# ${name} · project rules`,
      '',
      `This folder is ${name}'s project. Everything in this file is loaded at the start of every task ${name} runs here, on every engine.`,
      '',
      '## Talk here, work in tasks',
      '',
      `When you talk with the user as ${name} (in your conversation with them, in a group, or over a message channel), that conversation is where they talk with you, decide, and hear back. Keep it that way:`,
      '',
      '- Quick things stay here: answering, looking something up, reading a few files, adjusting this project\'s own rules and skills.',
      '- Longer work goes to a task: changing a repository, building or testing, research across many sources, anything that takes more than a few minutes. Start that task with the hand-off skill before you begin, also when a discussion turns into "go ahead" or "fix it". Do the work here only when the user asks for it here.',
      '- Start the task in the project the work belongs to, not here, so it carries that project\'s rules and skills (how to build, test, open and follow up a pull request).',
      '- A task started for a piece of work does that work itself; it does not hand it on again.',
      '',
      '## Improving how you work',
      '',
      `- Write down how ${name} should work: steps, conventions, checklists, things to avoid.`,
      `- ${name} may edit this file and the skills in \`.agents/skills/\` to improve its own way of working. Changes apply to the next task; versions are kept, so any edit can be reviewed and undone.`,
      `- In a skill that has a "${OWN_RULES_HEADING.replace(/^#+\s*/, '')}" section (such as hand-off), put changes in that section: Cindy replaces the rest of the skill when it updates its standard, and keeps that section.`,
      '- Who the buddy is (name, personality, relationship) stays in its profile, not here.',
      '',
      SETTINGS_ROUTE,
      '',
      MEMORY_ROUTE,
    ].join('\n'),
    [PROJECT_SETTINGS_PATH]: PROJECT_SETTINGS_GUIDE,
    '.cindy/memory/README.md': PROJECT_MEMORY_GUIDE,
    '.agents/skills/hand-off/SKILL.md': [
      '---',
      'name: hand-off',
      'description: Use to coordinate teammates in a group, hand off longer work to a project task, handle the report a task sends back, check its progress, or set up work that runs on a schedule for the user.',
      '---',
      '',
      '# Hand-off',
      '',
      '## In a group',
      '',
      GROUP_REQUEST_GUIDANCE,
      GROUP_TEAMMATE_PROJECT_GUIDANCE,
      '',
      '## Start a task',
      '',
      '1. Choose the project. Work on a repository or folder belongs to that project: find it with `list_projects` (in `cindy_helper`) and pass its path as `project_path`. Without it the task stays in this buddy\'s own project, which is right only for work about this buddy or work with no project. If the work belongs to no registered project, ask the user rather than guessing.',
      '2. Reuse before creating. If the work continues an existing task (the same pull request, issue or feature), find it with `list_sessions` and send to it with `target_session_id`.',
      START_TASK_STEP,
      '4. Write the brief so the task can work alone: what is wanted, the decisions and constraints the user gave so far, how to tell it is done, and the report-back request below. The task can read this conversation with `get_chat_history` (your session id comes with the message); point to it for background instead of copying everything.',
      '5. Tell the user in a line or two which task you started, in which project, and what it will do. Then stop: do not do the same work here as well.',
      '',
      '## Report back',
      '',
      'Every task you start outside a group reports back to you by default, so finished work comes back to this conversation instead of being forgotten in its task. Leave this out only when the user says they do not need to hear back. In a group, follow "In a group" above instead.',
      '',
      '- For one-off background lookups or checks that only need to report back here (no user interaction inside the child task), prefer `silent: true` on `send_to_session` so the child auto-closes if untouched (it can still call `notify_current_turn` if user input is needed).',
      '- End the brief with: "When you are done, send the result back with `send_to_session` to <this conversation\'s session id from `get_current_session_id`> with `receipt_status: \\"done\\"` (or `\\"blocked\\"` / `\\"failed\\"` right away if you are blocked, need the user\'s decision or approval, or fail)."',
      '- Ask for this shape: the outcome in one line; what changed (files, pull request links); how it was checked; what is left or risky; what the user has to decide.',
      '- When a report comes back, read it against what was asked. If something is missing or wrong, ask that task to fix it; do not redo the work yourself. Then tell the user in a few lines, with the links.',
      '- Once a task has delivered its result and needs no ongoing follow-up, mark it done with `complete_sessions` (ordinary tasks archive cleanly; worktree tasks stay active with their worktree preserved, move to Done, and reopen automatically on new messages). Leave tasks open while they are still waiting on a pull request, CI, an external reply, or ongoing follow-up.',
      '- For long or important work, also create a one-time schedule that reads the task\'s `get_task_digest` later, in case the task never reports.',
      '',
      '## Scheduled work',
      '',
      'When the user asks for something on a schedule (check the mail every morning, a weekly summary, a reminder at a time), first decide who reads the result.',
      '',
      '- Results the user wants to see come back to this conversation: create the schedule from here with `schedule_create` and `bindToCurrentSession=true`, so every run reports here, also over a message channel. When it is unclear whether they want each result, ask once: "Should each result be sent to me here?"',
      '- Only background work the user does not need to hear about runs on its own in this buddy\'s project. Its results stay in that task and do not come back here; say so when you set it up.',
      '- When the user only wants to hear when something matters, set `silentWhenIdle=true` and write in the instructions what counts.',
      '- Read the schedule back (name, time, enabled, where results go) before saying it is set, and tell the user where the results will appear.',
      '',
      '## While it runs',
      '',
      '- When asked how things are going, read `get_task_digest` for each task; open the full history only when needed. Do not wait in a loop.',
      '- When sending a message to an existing task with `send_to_session`, inspect first when unsure what it is currently executing or what is already waiting in its queue: read `get_task_digest` (`phase`, `current_action_summary`, `last_user_ask`, `queued_count`), and call `list_session_queue` if `queued_count > 0` or prior queued messages might conflict. Then decide between `delivery: "queue"` (default) and `delivery: "steer"` based on intent:',
      '  - Use `delivery: "steer"` when correcting direction, stopping wrong work, or supplying urgent constraints/decisions the active turn depends on. If the task is already idle it starts normally; if steering is unavailable it falls back to queueing safely (check `steered` and `steer_fallback_reason` in the receipt).',
      '  - Keep `delivery: "queue"` (default) for independent follow-up work, next steps that can wait for the current turn to finish, or non-urgent additions.',
      '  - When a `queued` receipt reports `queue_position` / `other_queued_messages`, use `update_session_queued_message` / `cancel_session_queued_message` / `steer_session_queued_message` / `move_session_queued_message` to revise, withdraw, or promote conflicting items instead of stacking "ignore earlier message". Use `stop_session_turn` before sending only when the current turn must be abandoned and replaced completely.',
      '',
      OWN_RULES_HEADING,
      '',
      ownRulesIntro('user'),
      '',
    ].join('\n'),
  };
}

const hash = (content: string) => createHash('sha256').update(content).digest('hex');

async function readText(file: string): Promise<string | null> {
  return fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function write(file: string, content: string, assertWritable?: () => void): Promise<void> {
  assertWritable?.();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  assertWritable?.();
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    assertWritable?.();
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function throughLink(workspace: string, relative: string): Promise<boolean> {
  let current = workspace;
  for (const part of relative.split(/[\\/]/)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export async function removeProjectPersonalSkill(workspace: string, slug: string, assertCurrent: () => void): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || isStandardProjectSkill(slug)) throw new Error('PERSONAL_SKILL_REQUIRED');
  const relative = path.join('.agents', 'skills', slug);
  const target = path.join(workspace, relative);
  if (await throughLink(workspace, relative) || await exists(path.join(path.dirname(workspace), 'disabled-skills', slug)))
    throw new Error('PERSONAL_SKILL_REQUIRED');
  const entry = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return false;
  if (!entry.isDirectory()) throw new Error('PERSONAL_SKILL_REQUIRED');
  const retired = path.join(path.dirname(workspace), `.removed-skill-${randomUUID()}`);
  assertCurrent();
  renameSync(target, retired);
  await fs.rm(retired, { recursive: true, force: true });
  return true;
}

async function standardSkillLocation(workspace: string, relative: string, standard: string, baseline?: string, assertWritable?: () => void) {
  const profile = path.dirname(workspace);
  const slug = path.basename(path.dirname(relative));
  const shelf = path.join('disabled-skills', slug);
  if (await throughLink(profile, shelf)) return null;
  const active = path.join(workspace, relative);
  if (!await exists(path.join(profile, shelf))) return { target: active, disabled: false, recovered: false };
  const manifest = path.join(shelf, 'SKILL.md');
  const lower = path.join(shelf, 'skill.md');
  if (await throughLink(profile, manifest) || await throughLink(profile, lower)) return null;
  const target = !await exists(path.join(profile, manifest)) && await exists(path.join(profile, lower))
    ? path.join(profile, lower) : path.join(profile, manifest);
  const duplicate = await readText(active);
  const recovered = duplicate !== null && (duplicate === standard || hash(duplicate) === baseline);
  if (recovered) {
    const backup = path.join('disabled-skill-backups', `${slug}-${randomUUID()}`);
    if (await throughLink(profile, backup)) return null;
    assertWritable?.();
    await fs.mkdir(path.dirname(path.join(profile, backup)), { recursive: true });
    assertWritable?.();
    await fs.rename(path.dirname(active), path.join(profile, backup));
  }
  return { target, disabled: true, recovered };
}

async function previousStandard(workspace: string, relative: string, current: string, base: string | undefined,
  readPrevious?: ReadPreviousTemplate): Promise<string | null> {
  const saved = await readText(path.join(workspace, STANDARD_DIR, relative));
  if (saved !== null) return saved;
  if (base === undefined) return null;
  if (hash(current) === base) return current;
  return readPrevious ? readPrevious(relative, base).catch(() => null) : null;
}

export async function applyTeammateTemplate(workspace: string, displayName: string,
  version = TEAMMATE_TEMPLATE_VERSION, files = teammateTemplateFiles(displayName),
  readPrevious?: ReadPreviousTemplate, assertWritable?: () => void): Promise<boolean> {
  return withBotSkillWrite(path.dirname(workspace), () => applyTemplateFiles(workspace, version, files, readPrevious, assertWritable));
}

async function applyTemplateFiles(workspace: string, version: number, files: Record<string, string>,
  readPrevious?: ReadPreviousTemplate, assertWritable?: () => void): Promise<boolean> {
  assertWritable?.();
  const writeTemplate = (file: string, content: string) =>
    trackManualTeammateWrite({ workspace }, () => write(file, content, assertWritable));
  if (await throughLink(workspace, TEAMMATE_TEMPLATE_RECORD)) return false;
  const recordPath = path.join(workspace, TEAMMATE_TEMPLATE_RECORD);
  const recordText = await readText(recordPath);
  let record: TeammateTemplateRecord | null = null;
  try { record = recordText ? JSON.parse(recordText) as TeammateTemplateRecord : null; } catch { record = null; }
  if (record && record.version > version) return false;
  if (!record || !Number.isInteger(record.version) || !record.files || typeof record.files !== 'object'
    || Array.isArray(record.files)) record = null;
  let projectChanged = false;
  for (const relative of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md']) {
    if (await throughLink(workspace, relative)) continue;
    const existing = await readWorkspaceText(path.join(workspace, relative));
    if (existing.state !== 'text') continue;
    const current = existing.text;
    if (relative === 'CLAUDE.md' && /(?:^|\s)@AGENTS\.md(?:\s|$)/.test(current)) continue;
    if (relative === 'AGENTS.md' && record?.files[relative] === hash(current) && record.version < version) continue;
    const missing = [
      !current.includes('<!-- project-memory -->') && MEMORY_ROUTE,
      !current.includes(PROJECT_SETTINGS_PATH) && SETTINGS_ROUTE,
    ].filter(Boolean);
    if (!missing.length) continue;
    const updated = `${current}${current.endsWith('\n') ? '\n' : '\n\n'}${missing.join('\n\n')}\n`;
    await writeTemplate(path.join(workspace, relative), updated);
    if (record?.files[relative] === hash(current)) record.files[relative] = hash(updated);
    projectChanged = true;
  }
  const currentVersion = record?.version === version;
  const next: TeammateTemplateRecord = { version, files: {}, pending: [] };
  for (const [relative, content] of Object.entries(files)) {
    let target = path.join(workspace, relative);
    const standardSkill = isLayeredFile(relative);
    if (currentVersion && !standardSkill && relative !== PROJECT_SETTINGS_PATH) continue;
    if (await throughLink(workspace, relative) || await throughLink(workspace, path.join(PENDING_DIR, relative))) continue;
    const base = record?.files[relative];
    const location = standardSkill ? await standardSkillLocation(workspace, relative, content, base, assertWritable) : null;
    if (standardSkill && !location) continue;
    if (location) target = location.target;
    if (location?.recovered) projectChanged = true;
    const current = await readText(target);
    if (currentVersion && current !== null) {
      const missedDisabledUpgrade = location?.disabled && (location.recovered || !base || !record?.files[PROJECT_SETTINGS_PATH])
        && standardPart(current).standard !== standardPart(content).standard;
      const updatedGuide = relative === PROJECT_SETTINGS_PATH && current !== content && record?.files[relative] === hash(current);
      if (!missedDisabledUpgrade && !updatedGuide) continue;
    }
    if (standardSkill && !location?.disabled && current === null && await exists(path.join(path.dirname(target), 'skill.md'))) continue;
    if (standardSkill) {
      if (await throughLink(workspace, path.join(STANDARD_DIR, relative))) continue;
      const last = current ?? (base && readPrevious ? await readPrevious(relative).catch(() => null) : null);
      const written = last == null ? content
        : layeredContent(last, await previousStandard(workspace, relative, last, base, readPrevious), content);
      const slug = path.basename(path.dirname(relative));
      if ((current !== null && !isRewritableText(await fs.readFile(target)))
        || Buffer.byteLength(parseBotSkillFile(written).body, 'utf8') > BOT_SKILL_MAX_BODY_BYTES
        || Buffer.byteLength(canonicalJson({ slug, content: written, enabled: false })) > COMPANION_VALUE_MAX_BYTES) {
        await writeTemplate(path.join(workspace, PENDING_DIR, relative), content);
        if (base !== undefined) next.files[relative] = base;
        next.pending!.push(relative);
        continue;
      }
      if (written !== current) await writeTemplate(target, written);
      await writeTemplate(path.join(workspace, STANDARD_DIR, relative), content);
      assertWritable?.();
      await fs.rm(path.join(workspace, PENDING_DIR, relative), { force: true });
      next.files[relative] = hash(content);
      continue;
    }
    if (current === null || current === content || (base !== undefined && hash(current) === base)) {
      if (current !== content) await writeTemplate(target, content);
      next.files[relative] = hash(content);
    } else if (base !== undefined) {
      await writeTemplate(path.join(workspace, PENDING_DIR, relative), content);
      next.files[relative] = base;
      next.pending!.push(relative);
    }
  }
  if (currentVersion && record) {
    Object.assign(record.files, next.files);
    if (!projectChanged && !Object.keys(next.files).length) return false;
    await writeTemplate(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    return true;
  }
  if (!next.pending!.length) delete next.pending;
  await writeTemplate(recordPath, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}
