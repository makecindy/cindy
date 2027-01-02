import type { SshHostSnapshotLike, SshMcpDeps, SshPoolLike } from '../types.js';
import type { SshToolResult } from './registry.js';

export function okPayload(data: Record<string, unknown>): SshToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }],
  };
}

export function errorPayload(
  errorCode: SshErrorCode,
  hint: string,
  extra?: Record<string, unknown>,
): SshToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          errorCode,
          data: { hint, ...(extra ?? {}) },
        }),
      },
    ],
    isError: true,
  };
}

export type SshErrorCode =
  | 'HOST_NOT_FOUND'
  | 'AMBIGUOUS_HOST'
  | 'SSH_AUTH_FAILED'
  | 'SSH_KEY_FILE_NOT_FOUND'
  | 'SSH_AGENT_UNAVAILABLE'
  | 'SSH_CONFIG_AUTH_UNSUPPORTED'
  | 'SSH_CONNECT_TIMEOUT'
  | 'SSH_HANDSHAKE_TIMEOUT'
  | 'SSH_AUTH_TIMEOUT'
  | 'SSH_CONNECT_FAILED'
  | 'EXEC_TIMEOUT'
  | 'PLUGIN_DISABLED'
  | 'HOST_ALREADY_EXISTS'
  | 'INVALID_ARGS'
  | 'SSH_CONFIG_OWNERSHIP_REQUIRED'
  | 'PRECONDITION_FAILED'
  | 'SSH_CONFIG_RELOAD_REQUIRED'
  | 'SSH_CONFIG_WRITE_FAILED'
  | 'RESULT_UNKNOWN'
  | 'INTERNAL';

export const PASSWORD_LOGIN_HINT =
  '主机目前只能用密码登录时，先在本机任务的命令行运行 `ssh-copy-id -i ~/.ssh/<公钥>.pub [-p 端口] 用户@主机` 装上公钥'
  + '（没有密钥就先 ssh-keygen 生成）：ssh 要密码时 Cindy 会直接弹卡片让用户输入，你看不到密码（macOS / Linux）。'
  + '不要在聊天里向用户索要密码。';

const REDACTION_FAILURE_TEXT = 'SSH error details are unavailable.';

export function safeRedactSensitiveText(
  deps: Pick<SshMcpDeps, 'redactSensitiveText'>,
  snapshot: SshHostSnapshotLike,
  text: string,
): string {
  try {
    return deps.redactSensitiveText(snapshot, text);
  } catch {
    return REDACTION_FAILURE_TEXT;
  }
}

export function hostBrief(
  s: SshHostSnapshotLike,
  deps: Pick<SshMcpDeps, 'redactSensitiveText'>,
): Record<string, unknown> {
  return {
    id: s.config.id,
    ...(s.config.displayName !== undefined ? { displayName: s.config.displayName } : {}),
    hostname: s.config.hostname,
    port: s.config.port,
    user: s.config.user,
    authMethod: s.config.authMethod,
    status: s.status,
    ...(s.lastAuthLabel ? { lastAuthLabel: s.lastAuthLabel } : {}),
    ...(s.lastError ? { lastError: safeRedactSensitiveText(deps, s, s.lastError) } : {}),
  };
}

export type ResolveHostResult =
  | { ok: true; snapshot: SshHostSnapshotLike }
  | { ok: false; result: SshToolResult };

export function resolveHost(
  pool: SshPoolLike,
  nameOrIp: string,
  deps: Pick<SshMcpDeps, 'redactSensitiveText'>,
): ResolveHostResult {
  const snapshots = pool.list();
  const byId = snapshots.find((s) => s.config.id === nameOrIp);
  if (byId) return { ok: true, snapshot: byId };

  const byHostname = snapshots.filter((s) => s.config.hostname === nameOrIp);
  if (byHostname.length === 1) return { ok: true, snapshot: byHostname[0] };
  if (byHostname.length > 1) {
    return {
      ok: false,
      result: errorPayload(
        'AMBIGUOUS_HOST',
        `hostname "${nameOrIp}" 命中多台已配置主机，请改用唯一的 alias（candidates 里的 id 字段）指定。`,
        { candidates: byHostname.map((snapshot) => hostBrief(snapshot, deps)) },
      ),
    };
  }

  return {
    ok: false,
    result: errorPayload(
      'HOST_NOT_FOUND',
      `"${nameOrIp}" 不在已配置的 SSH 主机里。确认 alias 拼写；确实没配置时用 ssh_add_host 添加，不要退回手拼 ssh 命令。`,
      { configuredHosts: snapshots.map((snapshot) => hostBrief(snapshot, deps)) },
    ),
  };
}

export const OUTPUT_CAP_CHARS = 32_000;
const TAIL_KEEP = 8_000;
const MARKER_RESERVE = 64;
const HEAD_KEEP = OUTPUT_CAP_CHARS - TAIL_KEEP - MARKER_RESERVE;

export function truncateOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_CAP_CHARS) return { text, truncated: false };
  const dropped = text.length - HEAD_KEEP - TAIL_KEEP;
  return {
    text:
      text.slice(0, HEAD_KEEP) +
      `\n...[truncated ${dropped} chars]...\n` +
      text.slice(text.length - TAIL_KEEP),
    truncated: true,
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function normalizeCommandLineEndings(command: string): string {
  let normalized = '';
  let quote: "'" | '"' | null = null;
  let inComment = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    const next = command[index + 1];

    if (inComment) {
      if (character === '\r' && next === '\n') {
        normalized += '\n';
        index += 1;
        inComment = false;
      } else if (character === '\n') {
        normalized += '\n';
        inComment = false;
      } else {
        normalized += character;
      }
      continue;
    }

    if (quote === "'") {
      normalized += character;
      if (character === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (character === '\\' && index + 1 < command.length) {
        normalized += character + command[index + 1];
        index += 1;
        continue;
      }
      normalized += character;
      if (character === '"') quote = null;
      continue;
    }

    if (character === '\\' && index + 1 < command.length) {
      if (next === '\r' && command[index + 2] === '\n') {
        normalized += '\\\n';
        index += 2;
        continue;
      }
      normalized += character + next;
      index += 1;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      normalized += character;
      continue;
    }

    if (character === '#' && (index === 0 || /[\s;&|()]/.test(command[index - 1]!))) {
      inComment = true;
      normalized += character;
      continue;
    }

    if (character === '\r' && next === '\n') {
      normalized += '\n';
      index += 1;
      continue;
    }

    normalized += character;
  }
  return normalized;
}

export function wrapCwd(command: string, cwd?: string): string {
  if (!cwd) return command;
  return `cd ${shellQuote(cwd)} && (${command}\n)`;
}

const EXEC_TIMEOUT_RE = / timed out after \d+ms$/;
const IPC_CODE_RE = /^\[([A-Z0-9_]+)\]\s*/;

export function splitIpcError(err: unknown): { code?: string; detail: string } {
  const message = err instanceof Error ? err.message : String(err);
  const match = IPC_CODE_RE.exec(message);
  return match ? { code: match[1], detail: message.slice(match[0].length) } : { detail: message };
}

export interface ClassifiedSshError {
  errorCode: SshErrorCode;
  hint: string;
}

export function classifySshError(
  err: unknown,
  deps: Pick<SshMcpDeps, 'redactSensitiveText'>,
  snapshot?: SshHostSnapshotLike,
): ClassifiedSshError {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = snapshot ? safeRedactSensitiveText(deps, snapshot, rawMessage) : rawMessage;

  if (EXEC_TIMEOUT_RE.test(message)) {
    return {
      errorCode: 'EXEC_TIMEOUT',
      hint:
        '命令执行超时。长任务请改成后台运行再轮询结果，例如 `nohup <cmd> > /tmp/task.log 2>&1 &`，随后用 ssh_exec 查看日志文件。',
    };
  }

  const { code, detail } = splitIpcError(message);
  switch (code) {
    case 'SSH_HOST_NOT_FOUND':
      return {
        errorCode: 'HOST_NOT_FOUND',
        hint: `主机不存在：${detail}。用 ssh_list_hosts 查看已配置主机。`,
      };
    case 'SSH_AUTH_FAILED':
      return {
        errorCode: 'SSH_AUTH_FAILED',
        hint: `SSH 认证失败（确定性错误，重试无效）：${detail}。${PASSWORD_LOGIN_HINT}`,
      };
    case 'SSH_KEY_FILE_NOT_FOUND':
      return {
        errorCode: 'SSH_KEY_FILE_NOT_FOUND',
        hint: `配置的私钥文件在本机磁盘上不存在/不可读（本机路径问题，不是网络或服务端错误）：${detail.replace(/^identity file not found:\s*/, '')}。请到「设置 → 远程连接」重新选择私钥或编辑主机的 Identity file 路径。`,
      };
    case 'SSH_AGENT_UNAVAILABLE':
      return {
        errorCode: 'SSH_AGENT_UNAVAILABLE',
        hint: `SSH Agent 当前不可用（重复连接不会自行恢复）：${detail}。请启动 ssh-agent，并用 ssh-add 加载对应私钥后重试。若同意让 Cindy 将未加密私钥读入进程内存用于签名，也可在首次声明该别名的实际 SSH 配置文件（~/.ssh/config 或其 Include 引入的文件，如 ~/.ssh/cindy.conf；不要在 Include 后追加同名 Host 块）的对应 Host 块内将已有认证标记（如 \`# xdt-maker:auth=agent\`）替换为 \`# xdt-maker:auth=key\`，没有标记时再单独添加 \`# xdt-maker:auth=key\`（保留同一块内的 IdentityFile），再到「设置 → 远程连接」点击「重新读取 ~/.ssh/config」后重试（直连仅支持未加密私钥）。`,
      };
    case 'SSH_CONFIG_AUTH_UNSUPPORTED':
      return {
        errorCode: 'SSH_CONFIG_AUTH_UNSUPPORTED',
        hint: `此主机的部分 SSH 配置规则超出 Cindy 当前支持的子集（重复连接无效，终端 SSH 仍可能成功）：${detail}。请检查 Match、条件 Include、IdentityAgent、IdentitiesOnly 和公钥设置。`,
      };
    case 'SSH_CONNECT_TIMEOUT':
      return {
        errorCode: 'SSH_CONNECT_TIMEOUT',
        hint: `没在超时内建立到目标端口的 TCP 连接（卡在网络层，不是认证失败）：${detail}。请先检查目标地址、端口和防火墙或安全组规则，再重试。`,
      };
    case 'SSH_HANDSHAKE_TIMEOUT':
      return {
        errorCode: 'SSH_HANDSHAKE_TIMEOUT',
        hint: `TCP 已经连上，但目标端口没有完成 SSH 握手（服务端未发版本行或握手停住）：${detail}。请确认该端口上确实是 sshd、服务未过载；排查方向与 TCP 连不上不同。`,
      };
    case 'SSH_AUTH_TIMEOUT':
      return {
        errorCode: 'SSH_AUTH_TIMEOUT',
        hint: `TCP 与 SSH 握手都已完成，超时发生在认证阶段：${detail}。请检查本机 ssh-agent 是否在等待确认或缺少密钥、以及服务端认证（如 LDAP/2FA）是否响应缓慢；这不是端口或版本行问题。`,
      };
    case 'RESULT_UNKNOWN':
      return {
        errorCode: 'RESULT_UNKNOWN',
        hint:
          detail ||
          'SSH 命令已发往远端，执行中途被中断，结果未知。请先核对远端状态再决定是否重试，不要直接重跑。',
      };
    default:
      return {
        errorCode: 'SSH_CONNECT_FAILED',
        hint: `SSH 连接/执行失败：${detail}。可用 ssh_host_status 查看主机状态后重试；反复失败请转告用户。`,
      };
  }
}
