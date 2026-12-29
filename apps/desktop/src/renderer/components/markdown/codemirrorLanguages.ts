import type { Extension } from '@codemirror/state';
import { StreamLanguage } from '@codemirror/language';
import { tags } from '@lezer/highlight';

export type CodeMirrorLanguageKey =
  | 'python'
  | 'json'
  | 'yaml'
  | 'jsx'
  | 'typescript'
  | 'tsx'
  | 'html'
  | 'css'
  | 'markdown'
  | 'cpp'
  | 'java'
  | 'rust'
  | 'go'
  | 'sql'
  | 'xml'
  | 'php'
  | 'csharp'
  | 'solidity'
  | 'kotlin'
  | 'dart'
  | 'scala'
  | 'swift'
  | 'ruby'
  | 'lua'
  | 'shell'
  | 'powershell'
  | 'toml'
  | 'ini'
  | 'perl'
  | 'groovy'
  | 'haskell'
  | 'r'
  | 'dockerfile'
  | 'diff'
  | 'protobuf'
  | 'fsharp'
  | 'vbnet'
  | 'http'
  | 'graphql';

const LANGUAGE_ALIASES = new Map<string, CodeMirrorLanguageKey>(
  Object.entries({
    python: 'python',
    py: 'python',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    javascript: 'jsx',
    js: 'jsx',
    jsx: 'jsx',
    typescript: 'typescript',
    ts: 'typescript',
    tsx: 'tsx',
    html: 'html',
    xhtml: 'html',
    css: 'css',
    scss: 'css',
    less: 'css',
    markdown: 'markdown',
    md: 'markdown',
    cpp: 'cpp',
    c: 'cpp',
    'c++': 'cpp',
    java: 'java',
    rust: 'rust',
    rs: 'rust',
    go: 'go',
    sql: 'sql',
    xml: 'xml',
    php: 'php',
    csharp: 'csharp',
    cs: 'csharp',
    'c#': 'csharp',
    solidity: 'solidity',
    sol: 'solidity',
    kotlin: 'kotlin',
    kt: 'kotlin',
    dart: 'dart',
    scala: 'scala',
    swift: 'swift',
    ruby: 'ruby',
    rb: 'ruby',
    lua: 'lua',
    bash: 'shell',
    sh: 'shell',
    zsh: 'shell',
    shell: 'shell',
    powershell: 'powershell',
    ps1: 'powershell',
    ps: 'powershell',
    toml: 'toml',
    ini: 'ini',
    properties: 'ini',
    perl: 'perl',
    pl: 'perl',
    groovy: 'groovy',
    gradle: 'groovy',
    haskell: 'haskell',
    hs: 'haskell',
    r: 'r',
    dockerfile: 'dockerfile',
    docker: 'dockerfile',
    diff: 'diff',
    patch: 'diff',
    protobuf: 'protobuf',
    proto: 'protobuf',
    fsharp: 'fsharp',
    vbnet: 'vbnet',
    http: 'http',
    graphql: 'graphql',
  }) as [string, CodeMirrorLanguageKey][],
);

const LANGUAGE_LOADERS: Record<CodeMirrorLanguageKey, () => Promise<Extension>> = {
  python: async () => (await import('@codemirror/lang-python')).python(),
  json: async () => (await import('@codemirror/lang-json')).json(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  jsx: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true }),
  typescript: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  tsx: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ jsx: true, typescript: true }),
  html: async () => (await import('@codemirror/lang-html')).html(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  cpp: async () => (await import('@codemirror/lang-cpp')).cpp(),
  java: async () => (await import('@codemirror/lang-java')).java(),
  rust: async () => (await import('@codemirror/lang-rust')).rust(),
  go: async () => (await import('@codemirror/lang-go')).go(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  php: async () => (await import('@codemirror/lang-php')).php(),
  csharp: async () => (await import('@replit/codemirror-lang-csharp')).csharp(),
  solidity: async () => {
    const { parser: solidityParser } = await import('@replit/codemirror-lang-solidity');
    return StreamLanguage.define({
      ...solidityParser,
      tokenTable: {
        ...solidityParser.tokenTable,
        functionName: tags.function(tags.variableName),
        parameterValue: tags.variableName,
        addressFunction: tags.function(tags.variableName),
        errorHandling: tags.keyword,
        contractRelated: tags.keyword,
        version: tags.number,
        etherUnit: tags.unit,
        doc: tags.docComment,
        docReserve: tags.docComment,
        mathematicalAndCryptographic: tags.standard(tags.variableName),
        abi: tags.standard(tags.variableName),
      },
    });
  },
  kotlin: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/clike')).kotlin),
  dart: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/clike')).dart),
  scala: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/clike')).scala),
  swift: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/swift')).swift),
  ruby: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/ruby')).ruby),
  lua: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/lua')).lua),
  shell: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell),
  powershell: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/powershell')).powerShell),
  toml: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml),
  ini: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/properties')).properties),
  perl: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/perl')).perl),
  groovy: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/groovy')).groovy),
  haskell: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/haskell')).haskell),
  r: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/r')).r),
  dockerfile: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile),
  diff: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/diff')).diff),
  protobuf: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/protobuf')).protobuf),
  fsharp: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/mllike')).fSharp),
  vbnet: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/vb')).vb),
  http: async () =>
    StreamLanguage.define((await import('@codemirror/legacy-modes/mode/http')).http),
  graphql: async () => (await import('cm6-graphql')).graphqlLanguage,
};

const loadedLanguageCache = new Map<CodeMirrorLanguageKey, Extension>();
const pendingLanguageLoads = new Map<CodeMirrorLanguageKey, Promise<Extension>>();

export function resolveCodeMirrorLanguageKey(
  alias: string | undefined,
): CodeMirrorLanguageKey | null {
  if (!alias) return null;
  return LANGUAGE_ALIASES.get(alias.toLowerCase()) ?? null;
}

export function hasCodeMirrorLanguage(alias: string | undefined): boolean {
  return resolveCodeMirrorLanguageKey(alias) !== null;
}

export function getLoadedCodeMirrorLanguage(alias: string | undefined): Extension | null {
  const key = resolveCodeMirrorLanguageKey(alias);
  if (!key) return null;
  return loadedLanguageCache.get(key) ?? null;
}

export function loadCodeMirrorLanguage(alias: string | undefined): Promise<Extension | null> {
  const key = resolveCodeMirrorLanguageKey(alias);
  if (!key || !Object.hasOwn(LANGUAGE_LOADERS, key)) return Promise.resolve(null);
  const cached = loadedLanguageCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingLanguageLoads.get(key);
  if (inflight) return inflight;
  const loader = LANGUAGE_LOADERS[key];
  const loading = Promise.resolve()
    .then(() => loader())
    .then((extension) => {
      loadedLanguageCache.set(key, extension);
      return extension;
    })
    .finally(() => {
      pendingLanguageLoads.delete(key);
    });
  pendingLanguageLoads.set(key, loading);
  return loading;
}

export function __resetCodeMirrorLanguageCacheForTests(): void {
  loadedLanguageCache.clear();
  pendingLanguageLoads.clear();
}
