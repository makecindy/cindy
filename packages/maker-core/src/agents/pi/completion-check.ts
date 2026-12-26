type Message = {
  role: string;
  content?: unknown;
  customType?: string;
  details?: { id?: string };
  stopReason?: string;
};

type Context = {
  cwd: string;
  sessionManager: { getSessionId(): string };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  signal?: AbortSignal;
};

type Call = { toolCallId: string; toolName: string; parentToolCallId?: string };
type Events = {
  input: { source: string; text: string; streamingBehavior?: string };
  tool_execution_start: Call & { args?: { command?: string; timeout?: number } };
  tool_execution_end: Call & { durationMs?: number; isError: boolean; result?: { structuredContent?: { exit_code?: number } } };
  before_agent_start: { prompt: string };
  agent_before_settle: {
    outcome: string;
    continue: boolean;
    entries: unknown[];
    context: { contextMessages: Message[]; pendingMessages: unknown[] };
  };
  context: { messages: Message[] };
  session_start: unknown;
  session_shutdown: unknown;
  session_compact: unknown;
  agent_settled: unknown;
};

type CheckApi = {
  on<K extends keyof Events>(name: K, handler: (event: Events[K], ctx: Context) => unknown): void;
};

export function installCompletionCheck(pi: CheckApi, enabled: (preamble?: string, userText?: string) => boolean, newId: () => string) {
  const marker = 'cindy:verification-checkpoint';
  const scriptCheck = /^(?:npm|pnpm|yarn|bun) (?:(?:--filter[= ]|-F |--workspace[= ]|-w )[\w@./-]+ )?(?:run )?(?:test|typecheck)(?::[\w.-]+)*(?: [\w./:@-]+)*$/;
  const check = /^(?:node --test|(?:python3? -m )?(?:pytest|unittest)|(?:go|cargo) test|(?:npx |pnpm exec )?(?:vitest run|jest|tsc --noEmit))(?: [\w./:-]+)*$/;
  const claim = /^(?:已(?:经)?(?:完成|修复|解决|实现)|修复完成|测试(?:全部)?通过|(?:done|fixed|completed|implemented|all tests passed)\b)/i;
  const allClear = /\b(?:no|zero|0) (?:(?:tests?|checks?) )?(?:failures?|failed|failing tests?|regressions?)\b|(?:没有|未发现|无|零|(?<!\d)0\s*(?:个|项)?)(?:测试)?(?:失败|问题|回归|错误)/gi;
  const caveat = /未|没|失败|无法|不(?:能|通过|可|确定)|跳过|受阻|仍需|待(?:验证|运行|确认|测试)|\b(?:not|no (?:tests?|checks?|verification|results?|evidence)|never|fail(?:ed|ing|ures?)?|unable|cannot|skipped|pending|blocked|unverified|untested|except|but)\b|n['’]t\b/i;
  type Turn = {
    session: string;
    cwd: string;
    command: string;
    prompt: string;
    changed: boolean;
    status: 'missing' | 'failed' | 'stale' | 'passed';
    seen: Set<string>;
    active: Map<string, string>;
    writes: Set<string>;
    running?: { id: string; stale: boolean };
    ticket?: string;
  };
  let turn: Turn | undefined;
  const clear = () => { turn = undefined; };
  const current = (ctx: Context) => turn && !ctx.signal?.aborted && ctx.hasPendingMessages?.() === false &&
    ctx.cwd === turn.cwd && ctx.sessionManager?.getSessionId?.() === turn.session && enabled();

  function requestedCommand(input: string) {
    if (typeof input !== 'string' || !/\x60/.test(input)) return;
    const text = input.trim();
    if (text.length > 1024 || /[\r\n<>]/.test(text)) return;
    const match = /^([^\x60]*(?:\brun\b|执行|运行|跑一下)\s*)\x60([^\x60]+)\x60[.。!！]?$/i.exec(text);
    if (!match || /^(?:\/|["'“])|不|无需|别|禁止|如果|可选|如何|怎么|示例|我来|\b(?:not|never|no|skip|avoid|without|if|unless|optional|example|how to|i will)\b|n['’]t\b/i.test(match[1]!)) return;
    return match[2];
  }

  pi.on('input', (event, ctx) => {
    clear();
    if (event.source !== 'rpc' || event.streamingBehavior || !ctx.isIdle?.()) return;
    const prompt = event.text;
    if (typeof prompt !== 'string' || prompt.length > 65_536) return;
    const boundary = prompt.lastIndexOf('\n\n');
    const userText = boundary < 0 ? prompt : prompt.slice(boundary + 2);
    const command = requestedCommand(userText);
    if (!command || !(check.test(command) || scriptCheck.test(command)) || !ctx.cwd) return;
    if (!enabled(boundary < 0 ? undefined : prompt.slice(0, boundary), userText)) return;
    const session = ctx.sessionManager?.getSessionId?.();
    if (!session) return;
    turn = {
      session, cwd: ctx.cwd, command, prompt, changed: false, status: 'missing',
      writes: new Set(), seen: new Set(), active: new Map(),
    };
  });

  pi.on('before_agent_start', ({ prompt }) => {
    if (turn && prompt !== turn.prompt) clear();
  });

  pi.on('tool_execution_start', ({ toolName, toolCallId, args, parentToolCallId }) => {
    if (!turn || turn.ticket) return;
    if (typeof toolCallId !== 'string' || !toolCallId || parentToolCallId || turn.seen.has(toolCallId) || turn.seen.size >= 256) return clear();
    turn.seen.add(toolCallId);
    turn.active.set(toolCallId, toolName);
    if (toolName === 'edit' || toolName === 'write') {
      turn.writes.add(toolCallId);
      if (turn.running) turn.running.stale = true;
    } else if (toolName === 'bash' && args?.command === turn.command) {
      if (turn.running || Object.keys(args).some(key => key !== 'command' && key !== 'timeout')) return clear();
      turn.running = { id: toolCallId, stale: turn.writes.size > 0 };
    } else if (!['read', 'grep', 'find', 'ls', 'update_plan'].includes(toolName)) clear();
  });

  pi.on('tool_execution_end', event => {
    if (!turn || turn.ticket) return;
    const { toolCallId, toolName, durationMs, isError } = event;
    if (turn.active.get(toolCallId) !== toolName || event.parentToolCallId ||
        typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return clear();
    turn.active.delete(toolCallId);
    if (turn.writes.delete(toolCallId)) {
      if (isError !== false) return clear();
      turn.changed = true;
      if (turn.status !== 'missing') turn.status = 'stale';
    } else if (toolName === 'bash') {
      const code = event.result?.structuredContent?.exit_code;
      if (turn.running?.id !== toolCallId || typeof code !== 'number' || !Number.isInteger(code) ||
          code < 0 || code >= 126 || isError !== (code !== 0)) return clear();
      turn.status = turn.running.stale ? 'stale' : code === 0 ? 'passed' : 'failed';
      turn.running = undefined;
    } else if (isError !== false) clear();
  });

  pi.on('agent_before_settle', (event, ctx) => {
    if (!turn || turn.ticket || !turn.changed || turn.status === 'passed' || turn.active.size) return;
    if (event.outcome !== 'completed' || event.continue !== false || event.entries?.length !== 0 ||
        event.context?.pendingMessages?.length !== 0 || !current(ctx)) return clear();
    const last = event.context.contextMessages?.at(-1);
    if (last?.role !== 'assistant' || last.stopReason !== 'stop' || !Array.isArray(last.content)) return;
    const text = last.content.filter(part => part?.type === 'text').map(part => part.text).join('\n').trim();
    const quote = String.fromCharCode(96);
    const prose = text.replaceAll(quote + turn.command + quote, '');
    if (!claim.test(text) || caveat.test(prose.replace(allClear, '')) || text.includes('?') || text.includes('？')) return;
    turn.ticket = newId();
    return {
      entries: [{ type: 'custom_message', customType: marker, content: '[Verification checkpoint]',
        details: { id: turn.ticket }, display: false }],
      continue: true,
    };
  });

  pi.on('context', ({ messages }, ctx) => {
    const checkpoint = (message: Message) => message?.role === 'custom' && message.customType === marker;
    if (!Array.isArray(messages) || !messages.some(checkpoint)) {
      if (turn?.ticket) clear();
      return;
    }
    const last = messages.at(-1)!;
    const deliver = turn?.ticket && checkpoint(last) && turn.ticket === last.details?.id && current(ctx);
    const status = turn?.status;
    if (turn?.ticket) clear();
    const filtered = messages.filter(message => !checkpoint(message));
    if (deliver) {
      const reason = status === 'stale' ? 'An edit overlapped or followed the requested verification.'
        : status === 'failed' ? 'The requested verification exited unsuccessfully.'
        : 'Cindy did not observe the requested verification in this turn.';
      filtered.push({
        ...last,
        content: reason + ' Respect existing permissions. Verify if allowed, or state what remains unverified. Do not retry a denied action.',
      });
    }
    return { messages: filtered };
  });

  pi.on('agent_settled', clear);
  pi.on('session_start', clear);
  pi.on('session_shutdown', clear);
  pi.on('session_compact', clear);
}
