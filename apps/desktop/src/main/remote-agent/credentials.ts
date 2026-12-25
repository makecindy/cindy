import {
  isSensitiveCredentialPath,
  shellCommandReadsCredentials,
  type CredentialCommandOptions,
  type GitRead,
} from '@cindy/maker-core';

const CONFIG_INSTRUCTION_SEGMENT =
  /([\\/])\.(claude|codex)(?=[\\/](?:(?:skills|agents|commands|rules|prompts)(?:[\\/]|$|[^\w.-])|(?:CLAUDE|AGENTS)(?:\.override)?\.md(?![\w.-])))/gi;

const PARENT_SEGMENT = /(^|[\\/\s'"=])\.\.(?=[\\/\s'"]|$)/;

const LOGIN_FILE = /(?:^|[\\/])(?:auth|\.credentials)\.json$/i;

const NON_SECRET_FILE_NAME =
  /(^|[\\/\s'"=:<>|;&(])(?:\.env\.(?:example|sample|template)|[^\\/\s'"=:<>|;&()]*\.pub)(?=$|[\s'"|;&()<>])/gi;

type ShareCommandOptions = Pick<CredentialCommandOptions, 'cwd' | 'platform'> & {
  resolveFilePath?: (operand: string, cwd: string) => string;
};

function credentialCommandOptions(opts: ShareCommandOptions): CredentialCommandOptions {
  const { resolveFilePath, ...shellOptions } = opts;
  const commandOptions = { ...shellOptions, ripgrepConfigActive: process.env.RIPGREP_CONFIG_PATH !== undefined };
  if (!resolveFilePath) return { ...commandOptions, sourceFileSelectors: true };
  let checkedPaths = 0;
  return {
    ...commandOptions,
    sourceFileSelectors: true,
    credentialTextTransform: shareCredentialText,
    fileReadRequiresConsent: ({ operand, cwd, priorSegmentsMayMutate }) => {
      checkedPaths += 1;
      if (!cwd || priorSegmentsMayMutate || checkedPaths > 64 || PARENT_SEGMENT.test(operand)
        || operand.includes(String.fromCharCode(92)) || /^~[^/]/.test(operand)
        || /[$\x60*?{}\[\]]/.test(operand)) return true;
      if (isShareCredentialPath(operand)) return true;
      try {
        return isShareCredentialPath(resolveFilePath(operand, cwd));
      } catch {
        return true;
      }
    },
  };
}

function shareCredentialText(text: string): string {
  const withoutInstructionDirs = PARENT_SEGMENT.test(text) ? text : text.replace(CONFIG_INSTRUCTION_SEGMENT, '$1_$2');
  return withoutInstructionDirs.replace(NON_SECRET_FILE_NAME, '$1_');
}

const LITERAL_SECRET_PATTERNS: readonly RegExp[] = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"$]+:[^\s/@'"$]+@/i,
  /\bhttps?:\/\/[A-Za-z0-9_-]{20,}@/i,
  /\bauthorization:\s*(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/,
  /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const COLON_PATH = /[\w.@{}~^/-]:([^\s'"|;&<>()]+)/g;

export function textSpellsOutSecret(text: string): boolean {
  return LITERAL_SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function commandSpellsOutSecret(command: string): boolean {
  if (textSpellsOutSecret(command)) return true;
  for (const match of command.matchAll(COLON_PATH)) {
    if (isShareCredentialPath(`/${match[1]}`)) return true;
  }
  return false;
}

export function isShareCredentialPath(target: string): boolean {
  if (typeof target !== 'string' || !target) return false;
  return isSensitiveCredentialPath(shareCredentialText(target)) || LOGIN_FILE.test(target);
}

function printsStoredCredentials(read: GitRead): boolean {
  return read.sub === 'credential' || read.sub.startsWith('credential-');
}

export function isShareCredentialCommand(
  command: string,
  workspaceRoots: string[],
  opts: ShareCommandOptions = {},
): boolean {
  return commandSpellsOutSecret(command)
    || shellCommandReadsCredentials(opts.resolveFilePath ? command : shareCredentialText(command), workspaceRoots, {
      ...credentialCommandOptions(opts),
      gitContentRead: () => false,
      gitConfigRead: () => false,
    });
}

export function shareCredentialGitReads(
  command: string,
  workspaceRoots: string[],
  opts: ShareCommandOptions = {},
): GitRead[] | null {
  if (commandSpellsOutSecret(command)) return null;
  const reads: GitRead[] = [];
  const collect = (read: GitRead) => {
    reads.push(read);
    return true;
  };
  const needsConsent = shellCommandReadsCredentials(opts.resolveFilePath ? command : shareCredentialText(command), workspaceRoots, {
    ...credentialCommandOptions(opts),
    gitContentRead: collect,
    gitConfigRead: (read) => !printsStoredCredentials(read) && collect(read),
  });
  return needsConsent || reads.length === 0 ? null : reads;
}
