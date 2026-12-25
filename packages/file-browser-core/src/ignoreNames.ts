export const BUILTIN_IGNORE_ALWAYS = [
  '.git/',
  '.svn/',
  '.hg/',
  '.DS_Store',
  'Thumbs.db',
];

export const BUILTIN_IGNORE_REVEALABLE = [
  'node_modules/',
  '__pycache__/',
  'vendor/',
  '.venv/',
  '.cache/',
  '.vs/',
  '.idea/',
  '.vscode-test/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  'target/',
  'bin/',
  'obj/',
  'Library/',
  'Temp/',
  'Logs/',
  'UserSettings/',
  'AssetDepotOutput/',
  'ChuangXiangEditorCache/',
];

export const WATCH_ALWAYS_IGNORE = ['node_modules', 'Library'] as const;

export const REVEALABLE_IGNORE_DIR_NAMES: ReadonlySet<string> = new Set(
  BUILTIN_IGNORE_REVEALABLE.map((name) => name.replace(/\/$/, '').toLowerCase()),
);
