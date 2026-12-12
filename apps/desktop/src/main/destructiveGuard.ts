const TOOL_NAME_DENY = /(delete|remove|unlink|rmdir|trash|erase)/i;

const SHELL_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\brm\b/, label: 'rm' },
  { pattern: /\brmdir\b/, label: 'rmdir' },
  { pattern: /\bunlink\b/, label: 'unlink' },
  { pattern: /\bdel\b/, label: 'del' },
  { pattern: /\berase\b/, label: 'erase' },
  { pattern: /\bRemove-Item\b/i, label: 'Remove-Item' },
  { pattern: /\bRemove-ItemProperty\b/i, label: 'Remove-ItemProperty' },
  { pattern: /\bRemove-Variable\b/i, label: 'Remove-Variable' },
  { pattern: /\bClear-Content\b/i, label: 'Clear-Content' },
  { pattern: /\bClear-Item\b/i, label: 'Clear-Item' },
  { pattern: /\bfind\b[^|;&]*\s-delete\b/, label: 'find -delete' },
  { pattern: /\bfind\b[^|;&]*\s-exec\s+rm\b/, label: 'find -exec rm' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/, label: 'git clean -f' },
];

const SHELL_TOOL_NAMES = new Set(['bash', 'powershell']);

export interface GuardResult {
  destructive: boolean;
  reason?: string;
}

export function checkDestructiveToolCall(
  toolName: string,
  input: Record<string, unknown> | undefined | null,
): GuardResult {
  const toolNameMatch = TOOL_NAME_DENY.exec(toolName);
  if (toolNameMatch) {
    return { destructive: true, reason: `tool name contains "${toolNameMatch[0]}"` };
  }

  if (SHELL_TOOL_NAMES.has(toolName.toLowerCase()) && input && typeof input === 'object') {
    const cmd = (input as { command?: unknown }).command;
    if (typeof cmd === 'string' && cmd.length > 0) {
      for (const { pattern, label } of SHELL_COMMAND_PATTERNS) {
        if (pattern.test(cmd)) {
          return { destructive: true, reason: `shell command contains \`${label}\`` };
        }
      }
    }
  }

  return { destructive: false };
}

export function buildDestructiveDenyMessage(toolName: string, reason: string): string {
  return [
    `Refused: \`${toolName}\` blocked because ${reason}.`,
    `This session (Feishu bot) is not allowed to delete anything from disk — ever.`,
    `If the user really needs the file removed, ask them via AskUserQuestion to confirm,`,
    `then have THEM delete it manually on their side. Do not try a workaround command.`,
  ].join(' ');
}
