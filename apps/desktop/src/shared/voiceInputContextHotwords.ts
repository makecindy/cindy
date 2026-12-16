const PUBLIC_TERMS = [
  'Cindy', 'Claude Code', 'Codex', 'Pi', 'Antigravity', 'DeepSeek', 'Qwen', 'OpenAI',
  'GitHub', 'GitLab', 'VSCode', 'TypeScript', 'JavaScript', 'Python', 'React',
  'Electron', 'Docker', 'PostgreSQL', 'MCP', 'ASR', 'API', 'PR',
];
const MAX_TERMS = 8;
const MAX_CHARS = 96;

type Dictionary = readonly { text: string }[];

function vocabulary(dictionary: Dictionary) {
  const terms = new Map(PUBLIC_TERMS.map(term => [term.toLowerCase(), term]));
  for (const { text } of dictionary) {
    if (text.length >= 2 && text.length <= 50) terms.set(text.toLowerCase(), text);
  }
  return terms;
}

export function validateVoiceContextHotwords(input: unknown, dictionary: Dictionary = []): string[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_TERMS) return [];
  return boundedTerms(input, vocabulary(dictionary));
}

function boundedTerms(input: readonly unknown[], terms: Map<string, string>): string[] {
  const selected = new Set<string>();
  let remaining = MAX_CHARS;
  for (const word of input) {
    if (typeof word !== 'string' || word.length > 50) continue;
    const term = terms.get(word.toLowerCase());
    if (!term || selected.has(term) || term.length > remaining) continue;
    selected.add(term);
    remaining -= term.length;
  }
  return [...selected];
}

export function collectVoiceContextHotwords(options: {
  workingDir?: string | null;
  agentName?: string | null;
  reply?: string;
  dictionary: Dictionary;
}): string[] {
  const terms = vocabulary(options.dictionary);
  const folder = options.workingDir?.split(/[\\/]/).filter(Boolean).at(-1);
  const agent = options.agentName === 'claude-code' ? 'Claude Code' : options.agentName;
  const candidates = new Set<string>();
  for (const name of [folder, agent]) {
    const term = name && terms.get(name.toLowerCase());
    if (term) candidates.add(term);
  }
  const reply = options.reply?.toLowerCase() ?? '';
  for (const [key, term] of terms) {
    if (candidates.size >= MAX_TERMS) break;
    if (!reply.includes(key)) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9_])${escaped}(?![a-z0-9_])`).test(reply)) candidates.add(term);
  }
  return boundedTerms([...candidates], terms);
}
