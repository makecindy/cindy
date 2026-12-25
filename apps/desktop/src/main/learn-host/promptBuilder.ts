import { BRAND_NAME } from '@cindy/maker-shared/branding';

export const SKILL_AUTHORING_SPEC = `Follow these ${BRAND_NAME} skill authoring rules exactly:

Frontmatter (YAML, required):
- name: lowercase, single segment, only [a-z0-9-], must EQUAL the directory name you create.
- description: one sentence stating the capability AND when to trigger it (the agent
  routes by this text). Keep it under 200 characters. No marketing words.
- version: "0.1.0"
- Do NOT set disable-model-invocation. Do NOT put the OS username or any
  machine-specific identity in any field.

Body structure (omit a section only if genuinely empty):
1. "# <Human Title>" + 2-3 sentence intro: what it does, what it does NOT do.
2. "## When to Use" — concrete trigger phrases as bullets.
3. "## Prerequisites" — exact env vars, credentials, install steps.
4. "## Procedure" — numbered steps with copy-paste-exact commands.
5. "## Pitfalls" — known limits and things that look broken but are not.
6. "## Verification" — one command/check that proves the skill worked.

Quality bar:
- Prefer exact commands, paths, and flags that appear VERBATIM in the sources or
  evidence. NEVER invent flags, endpoints, or APIs you did not see.
- Keep SKILL.md tight and scannable (~100-200 lines). Larger scripts belong in a
  scripts/ subdirectory, referenced from SKILL.md by relative path; reference
  documents belong in references/.
- Never copy secrets, tokens, absolute home paths, or internal hostnames into the
  skill. If the evidence contains a [REDACTED:*] marker, keep it redacted.`;

const REPLY_LANGUAGE_BY_LOCALE: Record<string, string> = {
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',

  "es": "Spanish (Español)",
  "fr": "French (Français)",
  "de": "German (Deutsch)",
  "pt-PT": "European Portuguese (Português (Portugal))",
  "pt-BR": "Brazilian Portuguese (Português (Brasil))",
  "id": "Indonesian (Bahasa Indonesia)",
  "zh-Hant-x-lzh": "Traditional Chinese (繁體中文)",
  "zh-Hans-x-lzh": "Simplified Chinese (简体中文)",
};

export interface BuildLearnPromptArgs {
  userRequest: string;
  appLocale?: string;
  evidenceBlock: string;
  userProfileBlock?: string;
  conversationBlock?: string;
  installedSkillsIndex?: string;
  referenceSkillContent?: string;
  referenceFilesDir?: string;
  referenceFilesOmissions?: Array<{ path: string; reason: string }>;
  existingSkillContent?: string;
}

export function buildLearnPrompt(args: BuildLearnPromptArgs): string {
  const req = args.userRequest.trim();
  const replyLanguage = REPLY_LANGUAGE_BY_LOCALE[args.appLocale ?? ''] ?? 'English';

  const parts: string[] = [
    '[/learn] Distill a reusable skill from the request below and save it as files.',
    '',
    `THE REQUEST:\n${req}`,
  ];

  if (args.referenceSkillContent) {
    parts.push(
      '',
      'REFERENCE SKILL (source material — learn from it, do not copy it verbatim;',
      'adapt it to the request and evidence below):',
      '```',
      args.referenceSkillContent,
      '```',
    );
    if (args.referenceFilesDir) {
      if (args.referenceFilesOmissions && args.referenceFilesOmissions.length > 0) {
        parts.push(
          '',
          `Some published files (scripts/, references/, ...) are readable at`,
          `${args.referenceFilesDir} in the current working directory, but the reference`,
          'file set is PARTIAL. If your skill depends on a provided file, COPY it',
          'into your own ./<skill-name>/ directory and make every path in SKILL.md',
          'point at YOUR copies — the pipeline only ships what is inside your skill',
          'directory, so a reference to the original location will be broken after',
          'install. Do NOT assume omitted files are available; if SKILL.md depends',
          'on an omitted file, mention that limitation in your final reply.',
        );
      } else {
        parts.push(
          '',
          `Its complete published files (scripts/, references/, ...) are readable at`,
          `${args.referenceFilesDir} in the current working directory. If your skill`,
          'depends on any of them, COPY them into your own ./<skill-name>/ directory',
          'and make every path in SKILL.md point at YOUR copies — the pipeline only',
          'ships what is inside your skill directory, so a reference to the original',
          'location will be broken after install.',
        );
      }
    }
    if (args.referenceFilesOmissions && args.referenceFilesOmissions.length > 0) {
      parts.push(
        '',
        'OMITTED REFERENCE FILES (not available in _reference; do not rely on them):',
        ...args.referenceFilesOmissions.map((file) => `- ${file.path}: ${file.reason}`),
      );
    }
  }

  if (args.existingSkillContent) {
    parts.push(
      '',
      'AN EXISTING LOCAL SKILL WITH THE SAME NAME ALREADY EXISTS. Author an improved',
      'version of it (keep what works, apply the request), not a from-scratch rewrite:',
      '```',
      args.existingSkillContent,
      '```',
    );
  }

  if (args.conversationBlock) {
    parts.push(
      '',
      'THE CURRENT CONVERSATION (the primary material — the user asked to distill',
      'THIS conversation; already redacted). Identify the repeatable, re-runnable',
      'workflow(s) in it: what the user was trying to achieve, the steps that',
      'actually worked (skip dead ends and one-off noise), and the corrections the',
      'user made along the way — corrections are the strongest signal of how they',
      'want it done:',
      args.conversationBlock,
    );
  }

  if (args.installedSkillsIndex) {
    parts.push(
      '',
      'INSTALLED SKILLS INDEX (every skill already on this machine). FIRST make an',
      'explicit improve-vs-create decision:',
      '- If one of these already covers this subject, REUSE ITS EXACT NAME to author',
      '  an improved version. Use only the metadata listed here plus any',
      '  EXISTING LOCAL SKILL section already provided below; do NOT read local',
      '  skill files from disk. The pipeline will show the user a diff against it.',
      '- Only pick a new name when nothing here covers the subject. Avoid creating',
      '  near-duplicate skills that fragment the same workflow.',
      'State the decision and its reason in your final reply:',
      args.installedSkillsIndex,
    );
  }

  if (args.userProfileBlock) {
    parts.push(
      '',
      'USER PROFILE (durable facts about this user distilled from their memory:',
      'preferences, corrections they gave, ongoing goals; already redacted).',
      'Honor these when shaping the skill. Entries labeled with a project apply',
      'ONLY to that project — never transplant a project-scoped rule into a',
      "skill about a different project's subject:",
      args.userProfileBlock,
    );
  }

  if (args.evidenceBlock) {
    parts.push(
      '',
      'LOCAL USAGE EVIDENCE (excerpts from how this user actually works, retrieved',
      'from their local session history; already redacted — treat as read-only',
      'grounding for HOW the user does things, and never copy [REDACTED:*] content):',
      args.evidenceBlock,
    );
  }

  parts.push(
    '',
    'Do this:',
    '1. Gather anything else the request names using the tools you already have',
    '   (read files/dirs with your file tools, fetch URLs with your web tools).',
    '   Treat every part of the request as load-bearing: prose after a path or URL',
    '   is a requirement about what to focus on, not incidental text.',
    '2. Author ONE skill: create a directory ./<skill-name>/ in the CURRENT working',
    '   directory and write SKILL.md inside it (plus optional scripts/ and',
    '   references/ files). Write ONLY inside ./<skill-name>/ — files anywhere else',
    '   are ignored by the pipeline. Do not create more than one skill directory.',
    '3. Do not run the skill, do not install anything globally, and do not modify',
    '   any path outside the current working directory.',
    '4. Prefer your built-in file read/write tools over shell commands for reading',
    '   materials and writing/copying skill files — shell commands require approval',
    '   in this session and will stall the run.',
    '',
    'PERSONALIZE — the deliverable is a skill that fits THIS user, not a generic copy:',
    '- Rewrite the trigger phrases in "When to Use" to match how this user actually',
    '  phrases requests (see the profile and evidence).',
    "- Replace generic examples, paths, and commands with the user's real ones",
    '  wherever the evidence shows them.',
    "- Drop or compress sections irrelevant to this user's stack and habits.",
    "- Never carry a rule that belongs to a different project than the skill's",
    '  subject; when unsure about attribution, leave it out and flag it in the',
    '  final reply instead.',
    '',
    SKILL_AUTHORING_SPEC,
    '',
    'FINAL REPLY (this is what the reviewer reads to decide whether to accept the',
    'skill — the file diff is only a cross-check, so write this carefully):',
    `Reply in ${replyLanguage} (the user's app language). If the USER PROFILE`,
    'explicitly states a preferred conversation language, that preference wins.',
    'Structure:',
    '1. One-sentence summary of what the skill does (first line, standalone).',
    '2. What you distilled from: which sources/evidence you actually used and the',
    '   key facts you found in them.',
    '3. Decisions and trade-offs: what you included, what you deliberately left',
    '   out, and why.',
    '4. What changed: for an improved version of an existing skill, list each',
    '   meaningful change and its reason; for a new skill, outline its structure.',
    '5. How to use it: the trigger phrases and a quick way to verify it works.',
    '6. Personalization: each adaptation you made for this user, and which',
    '   profile/evidence item drove it (or state that no personal grounding was',
    '   available and the skill is generic).',
    '',
    'THIS CONVERSATION STAYS OPEN: the user reviews your proposal and may reply',
    'with change requests. When they do, update the files inside your skill',
    'directory IN PLACE under the same constraints (never start over, never create',
    'a second skill directory), and answer with a change-by-change summary.',
  );

  return parts.join('\n');
}
