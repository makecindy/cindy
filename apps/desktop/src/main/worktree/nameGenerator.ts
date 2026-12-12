const ADJECTIVES: readonly string[] = [
  'pensive',
  'eager',
  'jolly',
  'silly',
  'epic',
  'brave',
  'calm',
  'clever',
  'curious',
  'dazzling',
  'earnest',
  'elegant',
  'fierce',
  'gentle',
  'happy',
  'humble',
  'inspiring',
  'keen',
  'lively',
  'loyal',
  'merry',
  'noble',
  'optimistic',
  'peaceful',
  'proud',
  'quirky',
  'radiant',
  'serene',
  'sharp',
  'silent',
  'sincere',
  'steady',
  'stoic',
  'sturdy',
  'sweet',
  'swift',
  'tender',
  'thoughtful',
  'tranquil',
  'trusty',
  'upbeat',
  'vibrant',
  'vigilant',
  'warm',
  'wise',
  'witty',
  'zealous',
  'amazing',
  'bold',
  'cheerful',
];

const SURNAMES: readonly string[] = [
  'lederberg',
  'turing',
  'lovelace',
  'hopper',
  'knuth',
  'dijkstra',
  'ritchie',
  'thompson',
  'kernighan',
  'torvalds',
  'stallman',
  'wozniak',
  'curie',
  'darwin',
  'einstein',
  'feynman',
  'galileo',
  'hawking',
  'newton',
  'pasteur',
  'tesla',
  'archimedes',
  'babbage',
  'bohr',
  'borg',
  'cohen',
  'colden',
  'edison',
  'engelbart',
  'euclid',
  'fermi',
  'goldberg',
  'goodall',
  'hamilton',
  'hertz',
  'hodgkin',
  'jang',
  'jepsen',
  'kalam',
  'kapitsa',
  'kepler',
  'lamarr',
  'leakey',
  'liskov',
  'mclean',
  'mendel',
  'mendeleev',
  'mirzakhani',
  'morse',
  'noether',
  'panini',
];

function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

export const MAX_RAW_NAME_LENGTH = 20;

const VALID_NAME_RE = /^[a-z0-9](?!.*--)[a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/;

export function validateWorktreeName(name: string): string | null {
  if (typeof name !== 'string') return '必须是字符串';
  if (name.length === 0) return '不能为空';
  if (name.length > MAX_RAW_NAME_LENGTH) return `长度不能超过 ${MAX_RAW_NAME_LENGTH} 个字符`;
  if (!VALID_NAME_RE.test(name)) {
    return '仅允许小写字母、数字、单个中划线; 必须以字母或数字开头/结尾';
  }
  return null;
}

export function generateRawName(): string {
  for (let i = 0; i < 50; i += 1) {
    const raw = `${pick(ADJECTIVES)}-${pick(SURNAMES)}`;
    if (raw.length <= MAX_RAW_NAME_LENGTH) return raw;
  }
  return `${pick(ADJECTIVES)}-${pick(SURNAMES)}`.slice(0, MAX_RAW_NAME_LENGTH);
}

export function avoidCollision(name: string, taken: readonly string[]): string {
  const takenSet = new Set(taken.map((t) => t.toLowerCase()));
  if (!takenSet.has(name.toLowerCase())) return name;
  let n = 2;
  while (n < 10000) {
    const candidate = `${name}-${n}`;
    if (!takenSet.has(candidate.toLowerCase())) return candidate;
    n += 1;
  }
  return `${name}-${Date.now()}`;
}

export function generateUniqueName(taken: readonly string[], maxAttempts = 5): string {
  for (let i = 0; i < maxAttempts; i += 1) {
    const raw = generateRawName();
    const takenSet = new Set(taken.map((t) => t.toLowerCase()));
    if (!takenSet.has(raw.toLowerCase())) return raw;
  }
  return avoidCollision(generateRawName(), taken);
}

export {
  blocksManagedWorktreeBranchNamespace,
  getBranchName,
  getManagedWorktreeBranchCandidates,
  getManagedWorktreeNameFromBranch,
  getManagedWorktreeReservedName,
  isManagedWorktreeBranchForName,
} from '../../shared/managedWorktreeBranches';
