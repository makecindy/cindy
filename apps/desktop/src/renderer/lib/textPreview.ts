import { categorizeByFilename, categorizeFile, extractExt } from './fileTypes';
import { basename } from './utils';

export const EXT_TO_LANG: Record<string, string> = {
  json: 'json',
  jsonc: 'json',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  rs: 'rust',
  sol: 'solidity',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  csx: 'csharp',
  cake: 'csharp',
  linq: 'csharp',
  vb: 'vbnet',
  fs: 'fsharp',
  fsi: 'fsharp',
  fsx: 'fsharp',
  scala: 'scala',
  sc: 'scala',
  groovy: 'groovy',
  gradle: 'groovy',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
  hs: 'haskell',
  proto: 'protobuf',
  php: 'php',
  dart: 'dart',
  lua: 'lua',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  globalconfig: 'ini',
  xml: 'xml',
  csproj: 'xml',
  fsproj: 'xml',
  vbproj: 'xml',
  props: 'xml',
  targets: 'xml',
  slnx: 'xml',
  resx: 'xml',
  nuspec: 'xml',
  config: 'xml',
  settings: 'xml',
  manifest: 'xml',
  runsettings: 'xml',
  pubxml: 'xml',
  filters: 'xml',
  ruleset: 'xml',
  dotsettings: 'xml',
  testsettings: 'xml',
  rdl: 'xml',
  rdlc: 'xml',
  resw: 'xml',
  xaml: 'xml',
  axaml: 'xml',
  plist: 'xml',
  ps1xml: 'xml',
  'csproj.user': 'xml',
  'fsproj.user': 'xml',
  'vbproj.user': 'xml',
  html: 'xml',
  htm: 'xml',
  razor: 'xml',
  cshtml: 'xml',
  vbhtml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  sql: 'sql',
  psql: 'sql',
  slnf: 'json',
  avsc: 'json',
  http: 'http',
  rest: 'http',
  graphql: 'graphql',
  gql: 'graphql',
  graphqls: 'graphql',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  mk: 'makefile',
  mak: 'makefile',
  sln: 'plaintext',
  bat: 'plaintext',
  cmd: 'plaintext',
  tf: 'plaintext',
  tfvars: 'plaintext',
  hcl: 'plaintext',
  bicep: 'plaintext',
  fbs: 'plaintext',
  thrift: 'plaintext',
  capnp: 'plaintext',
};

export const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd', 'mdx']);

const COMMON_EXTENSIONLESS_TEXT_FILENAMES = new Set([
  'license',
  'copying',
  'notice',
  'readme',
  'changelog',
  'authors',
  'contributors',
  'todo',
]);

export type Renderable = { kind: 'markdown' } | { kind: 'code'; lang: string } | { kind: 'text' };

export function detectRenderable(filePath: string): Renderable {
  const name = basename(filePath).toLowerCase();
  if (name === 'dockerfile') return { kind: 'code', lang: 'dockerfile' };
  if (name === 'makefile') return { kind: 'code', lang: 'makefile' };
  if (name === '.editorconfig' || name === '.globalconfig') {
    return { kind: 'code', lang: 'ini' };
  }

  const ext = extractExt(name).slice(1);

  if (MARKDOWN_EXTS.has(ext)) return { kind: 'markdown' };
  const lang = EXT_TO_LANG[ext];
  if (lang) return { kind: 'code', lang };
  return { kind: 'text' };
}

export function isTextPreviewSupported(filePath: string): boolean {
  const name = basename(filePath).trim();
  if (!name) return false;

  const ext = extractExt(name);
  if (ext) {
    return categorizeFile(ext) === 'text';
  }

  return (
    categorizeByFilename(name) === 'text' ||
    COMMON_EXTENSIONLESS_TEXT_FILENAMES.has(name.toLowerCase())
  );
}

export function buildFence(content: string, lang: string): string {
  let max = 2;
  const re = /`+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m[0].length > max) max = m[0].length;
  }
  const fence = '`'.repeat(max + 1);
  return `${fence}${lang}\n${content}\n${fence}`;
}
