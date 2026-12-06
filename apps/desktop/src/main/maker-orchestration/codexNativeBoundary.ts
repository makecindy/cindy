export interface ParsedAgentSwitchBoundary {
  fromAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  fromAgentDeviceId?: string | null;
  toAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  fromModel: string | null;
  fromProviderId?: string | null;
  toProviderId?: string | null;
  fromSdkSessionId: string | null;
  handoff?: string;
}

export interface CodexNativeBoundaryRow {
  role: string;
  content: string;
  agentMeta: string | null;
  createdAt: number;
}

export function parseAgentSwitchBoundary(content: string): ParsedAgentSwitchBoundary | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (
      parsed.fromAgentKind !== 'cc' &&
      parsed.fromAgentKind !== 'codex' &&
      parsed.fromAgentKind !== 'pi' &&
      parsed.fromAgentKind !== 'acp'
    )
      return null;
    const toAgentKind =
      parsed.toAgentKind === 'cc' ||
      parsed.toAgentKind === 'codex' ||
      parsed.toAgentKind === 'pi' ||
      parsed.toAgentKind === 'acp'
        ? parsed.toAgentKind
        : undefined;
    return {
      fromAgentKind: parsed.fromAgentKind,
      ...(Object.hasOwn(parsed, 'fromAgentDeviceId')
        ? { fromAgentDeviceId: typeof parsed.fromAgentDeviceId === 'string' ? parsed.fromAgentDeviceId : null }
        : {}),
      toAgentKind,
      fromModel: typeof parsed.fromModel === 'string' ? parsed.fromModel : null,
      ...(Object.hasOwn(parsed, 'fromProviderId')
        ? {
            fromProviderId:
              typeof parsed.fromProviderId === 'string' ? parsed.fromProviderId : null,
          }
        : {}),
      ...(Object.hasOwn(parsed, 'toProviderId')
        ? {
            toProviderId: typeof parsed.toProviderId === 'string' ? parsed.toProviderId : null,
          }
        : {}),
      fromSdkSessionId:
        typeof parsed.fromSdkSessionId === 'string' && parsed.fromSdkSessionId
          ? parsed.fromSdkSessionId
          : null,
      handoff: typeof parsed.handoff === 'string' && parsed.handoff ? parsed.handoff : undefined,
    };
  } catch {
    return null;
  }
}

export function parseCodexNativeForkAnchor(raw: string | null): {
  sdkSessionId: string;
  turnId: string;
} | null {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as Record<string, unknown>;
    if (meta.turnCompleted !== true) return null;
    const anchor = meta.nativeForkAnchor;
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
    const candidate = anchor as Record<string, unknown>;
    if (
      candidate.agentKind !== 'codex' ||
      candidate.kind !== 'turn' ||
      typeof candidate.sdkSessionId !== 'string' ||
      !candidate.sdkSessionId ||
      typeof candidate.id !== 'string' ||
      !candidate.id
    ) {
      return null;
    }
    return { sdkSessionId: candidate.sdkSessionId, turnId: candidate.id };
  } catch {
    return null;
  }
}

/**
 * 宿主合成的 UI 卡片（模型组路由提示、上下文重建卡、模型切换分隔卡、MCP App 卡、
 * Goal / 评审 / 语音 / 伙伴 / 导入 / Cindy Make 卡片等）也以 role='assistant' 落库，
 * 但不是底层 Codex turn 的真实模型输出；在解析原生 turn 锚点或事件时间戳时必须跳过，
 * 否则会遮蔽上一轮真实锚点，或把首轮/重建后的系统提示卡误判成上一轮输出导致回退/
 * 分叉找不到原生 turn 边界。
 */
function isSyntheticCodexAssistantRow(
  row: Pick<CodexNativeBoundaryRow, 'content' | 'agentMeta'>,
): boolean {
  if (row.agentMeta) {
    try {
      const meta = JSON.parse(row.agentMeta) as Record<string, unknown> | null;
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        if (
          Boolean(meta.pluginModelRoute) ||
          Boolean(meta.contextRebuild) ||
          Boolean(meta.modelChange) ||
          Boolean(meta.mcpApp) ||
          Boolean(meta.systemCardType) ||
          Boolean(meta.goalCompletion) ||
          Boolean(meta.goalNotice) ||
          Boolean(meta.cindyMakeCompletion) ||
          Boolean(meta.reviewRun) ||
          Boolean(meta.scheduleSkip) ||
          Boolean(meta.voiceCall) ||
          Boolean(meta.botCollaboration) ||
          Boolean(meta.botDirectMessage) ||
          Boolean(meta.botAuthorization) ||
          Boolean(meta.botStarterOptions) ||
          Boolean(meta.sessionImport)
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  if (row.content && row.content.includes('__cindyMakeCard')) {
    try {
      const parsed = JSON.parse(row.content) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Boolean(parsed.__cindyMakeCard)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveCodexTurnAnchor(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): string | undefined {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.role === 'context_rebuild') {
      // 重建之后是新的原生线程;不能从更早片段借 turn 锚点。
      return undefined;
    }
    if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
      continue;
    }
    if (row.role === 'user' && timelineSdkSessionId === sourceSdkSessionId) {
      return undefined;
    }
    if (
      row.role !== 'assistant' ||
      timelineSdkSessionId !== sourceSdkSessionId ||
      isSyntheticCodexAssistantRow(row)
    ) {
      continue;
    }
    const anchor = parseCodexNativeForkAnchor(row.agentMeta);
    // The newest assistant in this native segment is the requested boundary.
    // If that row predates anchors, belongs to a failed turn, or is malformed,
    // fall back for the whole fork instead of silently truncating at an older turn.
    return anchor?.sdkSessionId === sourceSdkSessionId ? anchor.turnId : undefined;
  }
  return undefined;
}

export function resolveCodexForkEventTimestamp(rows: CodexNativeBoundaryRow[]): number | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    // A new native segment has no event to anchor yet. Never borrow time from
    // an earlier engine or the host's handoff marker.
    if (row.role === 'agent_switch' || row.role === 'context_rebuild' || row.role === 'user') return undefined;
    if (row.role === 'assistant' && isSyntheticCodexAssistantRow(row)) continue;
    // Error rows can be backdated to user.createdAt + 1; user persistence may
    // precede turn/start. Only actual model/tool output proves the turn began.
    if (['assistant', 'tool_use', 'tool_result', 'thinking'].includes(row.role)) {
      return row.createdAt;
    }
  }
  return undefined;
}

/**
 * rows 之内是否没有属于 sourceSdkSessionId 原生线程的 user 行,即目标是该线程的第一轮。
 * 归属判定与 resolveCodexTurnAnchor 一致:agent_switch 之前的片段属于其 fromSdkSessionId
 * (切回停泊线程时仍是同一条线程);最近的 context_rebuild 截断更早历史,重建前的
 * agent_switch 不能把归属设回当前线程。
 * 不可解析的 switch 直接返回 false;合法但 fromSdkSessionId 为空(例如首轮发送前就
 * 触发了模型组跨引擎切换,原引擎尚未运行过任何轮次)的 switch 只把该片段记为归属不明,
 * 若该片段内确实存在 user 行才 fail-closed 返回 false,前面没有任何 user 行时仍判定
 * 为当前原生线程的第一轮。
 * rows 必须完整覆盖当前时间线(/clear 之后的可见行 + context_rebuild 标记);窗口被截断时
 * 调用方不得据此判定。
 */
export function isCodexNativeThreadStart(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): boolean {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.role === 'context_rebuild') {
      // 重建之后是新的原生线程;更早的 agent_switch 不能把归属设回当前线程。
      break;
    }
    if (row.role === 'agent_switch') {
      const boundary = parseAgentSwitchBoundary(row.content);
      if (!boundary) return false;
      timelineSdkSessionId = boundary.fromSdkSessionId;
      continue;
    }
    if (
      row.role === 'user' &&
      (timelineSdkSessionId === null || timelineSdkSessionId === sourceSdkSessionId)
    ) {
      return false;
    }
  }
  return true;
}
