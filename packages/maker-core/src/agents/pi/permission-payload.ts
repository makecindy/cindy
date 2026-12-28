export interface PiPermissionPayload {
  toolName: string;
  input: Record<string, unknown>;
  inputIncomplete: boolean;
  resolvedCredentialPaths?: string[] | null;
  resolvedWritePath?: string | null;
  resolvedWritableRoots?: string[] | null;
  controlPlaneWrite?: unknown;
}

export const PI_QUESTION_PREFLIGHT_TOOL_NAME = 'cindy:ask_user_question_preflight';
export const PI_SUBAGENT_APPROVAL_BUDGET_BYTES = 512 * 1024;
export const PI_SUBAGENT_APPROVAL_TOO_LARGE = 'Request too large; split it into smaller operations.';
export const PI_PERMISSION_UNREADABLE = 'Request unreadable; try a smaller operation.';

const CREDENTIAL_EVIDENCE_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls', 'bash', 'powershell']);
const WRITE_EVIDENCE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit']);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const parseEvidencePaths = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length <= 64 && value.every(isNonEmptyString) ? value : null;

export function parsePiPermissionPayload(raw: unknown): PiPermissionPayload | null {
  if (typeof raw !== 'string') return null;
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return null; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { toolName, inputIncomplete, ...rest } = payload as Record<string, unknown>;
  if (typeof toolName !== 'string' || !toolName) return null;
  const input = rest.input === undefined && toolName === PI_QUESTION_PREFLIGHT_TOOL_NAME ? {} : rest.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { resolvedCredentialPaths, resolvedWritePath, resolvedWritableRoots, ...other } = rest;
  return {
    ...other,
    toolName,
    input: input as Record<string, unknown>,
    inputIncomplete: inputIncomplete === true,
    ...(CREDENTIAL_EVIDENCE_TOOLS.has(toolName)
      ? { resolvedCredentialPaths: parseEvidencePaths(resolvedCredentialPaths) } : {}),
    ...(WRITE_EVIDENCE_TOOLS.has(toolName) ? {
      resolvedWritePath: isNonEmptyString(resolvedWritePath) ? resolvedWritePath : null,
      resolvedWritableRoots: parseEvidencePaths(resolvedWritableRoots),
    } : {}),
  };
}

export function fitPiSubagentApprovalPayload(raw: string, maxBytes: number): string | null {
  const fits = (text: string): boolean => new TextEncoder().encode(JSON.stringify(text)).length <= maxBytes;
  if (fits(raw)) return raw;
  const maxListedChanges = 100;
  const contentKeys = ['content', 'edits', 'oldText', 'newText'];
  try {
    const payload = JSON.parse(raw);
    if (!payload || !payload.input || typeof payload.input !== 'object' || Array.isArray(payload.input)) return null;
    const fileChange = payload.toolName === 'write' || payload.toolName === 'edit';
    for (const limit of [4000, 400]) {
      const shorten = (value: unknown, key: string): unknown => {
        if (typeof value === 'string') {
          if (value.length <= limit || (fileChange && !contentKeys.includes(key))) return value;
          const end = /[\uD800-\uDBFF]/.test(value.charAt(limit - 1)) ? limit - 1 : limit;
          return '[Content omitted: showing the first ' + end + ' of ' + value.length + ' characters]\n' + value.slice(0, end);
        }
        if (Array.isArray(value)) {
          const listed = fileChange ? value.slice(0, maxListedChanges) : value;
          const shown = listed.map((entry) => shorten(entry, key));
          return listed.length === value.length ? shown
            : [...shown, '[Content omitted: ' + (value.length - listed.length) + ' more changes]'];
        }
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, shorten(entry, name)]));
      };
      const shortened = JSON.stringify({
        ...payload,
        input: shorten(payload.input, ''),
        ...(fileChange ? {} : { inputIncomplete: true }),
      });
      if (fits(shortened)) return shortened;
    }
    return null;
  } catch { return null; }
}
