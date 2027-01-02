import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseFrontmatterDocument } from '@cindy/frontmatter';
import { stripTrailingPathSeparators } from '../../shared/pathText';
import {
  codexToolOutputText,
  commandTextsFromToolInput,
  isTruncatedToolOutput,
  runningScriptCellId,
  skillFilePathsInCommand,
} from './usageToolText';

export type SkillUsageAgentKind = 'claude-code' | 'codex' | 'pi' | 'acp';

export type SkillUsageExposureSource =
  | 'claude_skill_tool'
  | 'claude_invoked_skill_attachment'
  | 'claude_skill_content_injection'
  | 'claude_skill_file_read'
  | 'codex_skill_injection'
  | 'codex_skill_file_read'
  | 'pi_skill_injection'
  | 'pi_skill_file_read'
  | 'acp_skill_invocation'
  | 'acp_skill_tool'
  | 'acp_skill_file_read';

export type SkillDocumentHashSource = 'transcript_skill_content' | 'transcript_file_read' | 'unavailable';

export interface SkillUsageTranscriptMeta {
  agentKind: SkillUsageAgentKind;
  sessionId: string;
  sdkSessionId: string;
  rawFilePath: string;
}

export interface SkillUsageTranscriptInput extends SkillUsageTranscriptMeta {
  lines: string[];
}

export interface SkillUsageTranscriptStreamAnalyzer {
  pushLine(line: string): void;
  pushRecord(record: Record<string, unknown>): void;
  finish(): SkillUsageAnalysisResult;
}

export interface SkillUsageObservation {
  toolCallCount: number;
  repeatedToolCallCount: number;
  toolErrorCount: number;
  commandCallCount: number;
  commandFailureCount: number;
}

export interface SkillUsageExposure {
  id: string;
  agentKind: SkillUsageAgentKind;
  sessionId: string;
  sdkSessionId: string;
  rawFilePath: string;
  rawLineNo: number;
  skillName: string;
  skillPath: string | null;
  skillDocumentHash: string | null;
  exposureContentHash: string;
  documentHashSource: SkillDocumentHashSource;
  source: SkillUsageExposureSource;
  toolUseId: string | null;
  seenAt: number;
  observation: SkillUsageObservation;
}

export interface SkillUsageAnalysisResult {
  exposures: SkillUsageExposure[];
}

interface PendingSkillTool {
  toolUseId: string;
  skillName: string;
}

interface PendingToolCall {
  toolName: string;
  signature: string;
  isCommand: boolean;
  exposures: SkillUsageExposure[];
}

interface PendingSkillRead {
  skillPaths: string[];
  partial?: boolean;
  countsWithoutDocument?: boolean;
}

interface ExposureInput {
  lineNo: number;
  source: SkillUsageExposureSource;
  text: string;
  toolUseId: string | null;
  fallbackSkillName: string | null;
  seenAt: number;
  startExposureGroup?: boolean;
  skillPath?: string | null;
  documentIncomplete?: boolean;
}

type AddExposure = (params: ExposureInput) => void;

interface TranscriptState {
  addExposure: AddExposure;
  activeExposures: () => SkillUsageExposure[];
  pendingToolCalls: Map<string, PendingToolCall>;
  pendingSkillReads: Map<string, PendingSkillRead>;
  repeatedToolSignaturesByExposureId: () => Map<string, Map<string, number>>;
}

interface ClaudeTranscriptState extends TranscriptState {
  pendingSkillTools: Map<string, PendingSkillTool>;
}

interface CodexTranscriptState extends TranscriptState {
  runningSkillReads: Map<string, PendingSkillRead>;
}

interface SkillContentParts {
  skillPath: string | null;
  skillName: string | null;
  documentContentForHash: string;
  exposureContentForHash: string;
}

const PI_SKILL_BLOCK_RE = /(?:^|\n)<skill name="([^"]+)" location="([^"]+)">\r?\n([\s\S]*?)\r?\n<\/skill>/;
const SKILL_COMMAND_RE = /^\s*\/(?:(?:skill|cindy|cindy-plugin-[^\s:/]+):)?([^\s/]+)(?=\s|$)/i;
const ACP_PATH_FIELDS = ['file_path', 'path', 'filePath', 'absolute_path', 'target_file', 'Path'] as const;

export function createSkillUsageTranscriptAnalyzer(
  input: SkillUsageTranscriptMeta,
): SkillUsageTranscriptStreamAnalyzer {
  const exposures: SkillUsageExposure[] = [];
  const exposureIds = new Set<string>();
  const pendingSkillTools = new Map<string, PendingSkillTool>();
  const pendingToolCalls = new Map<string, PendingToolCall>();
  const pendingSkillReads = new Map<string, PendingSkillRead>();
  const runningSkillReads = new Map<string, PendingSkillRead>();
  let activeExposures: SkillUsageExposure[] = [];
  let activeRepeatedToolSignatures = new Map<string, Map<string, number>>();
  const turnSlashInvocations = new Map<string, SkillUsageExposure>();
  let lineNo = 0;

  const addExposure: AddExposure = (params) => {
    const parts = parseSkillContent(params.text);
    const skillName = params.fallbackSkillName ?? parts.skillName ?? basenameWithoutTrailingSlash(parts.skillPath) ?? 'unknown';
    if (!parts.exposureContentForHash.trim()) return;
    const id = makeExposureId(input.rawFilePath, input.sessionId, params.lineNo, params.toolUseId, skillName);
    if (exposureIds.has(id)) return;
    exposureIds.add(id);
    if (params.startExposureGroup !== false) {
      activeExposures = [];
      activeRepeatedToolSignatures = new Map();
    }
    const documentHash = resolveDocumentHash(params.source, parts, params.documentIncomplete === true);
    const slashInvocation = turnSlashInvocations.get(skillName.toLowerCase());
    if (slashInvocation) {
      turnSlashInvocations.delete(skillName.toLowerCase());
      Object.assign(slashInvocation, {
        skillName,
        skillPath: params.skillPath ?? parts.skillPath,
        skillDocumentHash: documentHash.skillDocumentHash,
        exposureContentHash: hashSkillContent(parts.exposureContentForHash),
        documentHashSource: documentHash.documentHashSource,
        source: params.source,
        toolUseId: params.toolUseId,
      });
      activeExposures.push(slashInvocation);
      activeRepeatedToolSignatures.set(slashInvocation.id, new Map());
      return;
    }
    const exposure: SkillUsageExposure = {
      id,
      agentKind: input.agentKind,
      sessionId: input.sessionId,
      sdkSessionId: input.sdkSessionId,
      rawFilePath: input.rawFilePath,
      rawLineNo: params.lineNo,
      skillName,
      skillPath: params.skillPath ?? parts.skillPath,
      skillDocumentHash: documentHash.skillDocumentHash,
      exposureContentHash: hashSkillContent(parts.exposureContentForHash),
      documentHashSource: documentHash.documentHashSource,
      source: params.source,
      toolUseId: params.toolUseId,
      seenAt: params.seenAt,
      observation: createEmptyObservation(),
    };
    exposures.push(exposure);
    if (params.source === 'acp_skill_invocation') turnSlashInvocations.set(skillName.toLowerCase(), exposure);
    activeExposures.push(exposure);
    activeRepeatedToolSignatures.set(exposure.id, new Map());
  };

  const state = {
    addExposure,
    activeExposures: () => activeExposures,
    pendingSkillTools,
    pendingToolCalls,
    pendingSkillReads,
    runningSkillReads,
    repeatedToolSignaturesByExposureId: () => activeRepeatedToolSignatures,
  };
  const isIdle = () => activeExposures.length === 0
    && pendingSkillTools.size === 0
    && pendingToolCalls.size === 0
    && pendingSkillReads.size === 0
    && runningSkillReads.size === 0;
  const handleRecord = (obj: Record<string, unknown>): void => {
    if (isUserTurnBoundary(obj, input.agentKind)) {
      turnSlashInvocations.clear();
      activeExposures = [];
      activeRepeatedToolSignatures = new Map();
    }
    const timestamp = typeof obj.timestamp === 'number'
      ? obj.timestamp
      : timestampFromIso(stringValue(obj.timestamp));
    if (input.agentKind === 'claude-code') handleClaudeRecord(obj, lineNo, timestamp, state);
    else if (input.agentKind === 'codex') handleCodexRecord(obj, lineNo, timestamp, state);
    else if (input.agentKind === 'pi') handlePiRecord(obj, lineNo, timestamp, state);
    else handleAcpRecord(obj, lineNo, timestamp, state);
  };

  return {
    pushLine(line: string): void {
      lineNo += 1;
      if (isIdle() && !/skill/i.test(line)) return;
      const obj = parseJsonObject(line);
      if (obj) handleRecord(obj);
    },
    pushRecord(record: Record<string, unknown>): void {
      lineNo += 1;
      handleRecord(record);
    },
    finish(): SkillUsageAnalysisResult {
      return { exposures };
    },
  };
}

export function analyzeSkillUsageTranscript(input: SkillUsageTranscriptInput): SkillUsageAnalysisResult {
  const analyzer = createSkillUsageTranscriptAnalyzer(input);
  for (let i = 0; i < input.lines.length; i += 1) {
    analyzer.pushLine(input.lines[i]);
  }
  return analyzer.finish();
}

export function hashSkillContent(content: string): string {
  return sha256(normalizeSkillContent(content));
}

function handleClaudeRecord(
  obj: Record<string, unknown>,
  lineNo: number,
  seenAt: number,
  state: ClaudeTranscriptState,
): void {
  if (isRecord(obj.attachment) && obj.attachment.type === 'invoked_skills') {
    const skills = Array.isArray(obj.attachment.skills) ? obj.attachment.skills : [];
    let isFirstExposureInGroup = true;
    for (const skill of skills) {
      if (!isRecord(skill)) continue;
      const content = stringValue(skill.content);
      if (!content) continue;
      state.addExposure({
        lineNo,
        source: 'claude_invoked_skill_attachment',
        text: content,
        toolUseId: null,
        fallbackSkillName: stringValue(skill.name) || null,
        seenAt,
        startExposureGroup: isFirstExposureInGroup,
      });
      isFirstExposureInGroup = false;
    }
    return;
  }

  const type = stringValue(obj.type);
  if ((type !== 'assistant' && type !== 'user') || !isRecord(obj.message)) return;

  const message = obj.message;
  if (type === 'assistant') {
    handleClaudeAssistantMessage(message, state);
    return;
  }

  const sourceToolUseId = stringValue(obj.sourceToolUseID);
  const pendingSkill = sourceToolUseId ? state.pendingSkillTools.get(sourceToolUseId) : null;
  const text = extractText(message.content);
  if (looksLikeSkillContent(text)) {
    const linkedPendingSkill = pendingSkill ?? pendingSkillForContent(text, state.pendingSkillTools);
    const source = linkedPendingSkill ? 'claude_skill_tool' : 'claude_skill_content_injection';
    state.addExposure({
      lineNo,
      source,
      text,
      toolUseId: linkedPendingSkill?.toolUseId ?? null,
      fallbackSkillName: linkedPendingSkill?.skillName ?? null,
      seenAt,
    });
    if (linkedPendingSkill) state.pendingSkillTools.delete(linkedPendingSkill.toolUseId);
    return;
  }

  for (const result of extractToolResults(message.content)) {
    const pendingSkillRead = state.pendingSkillReads.get(result.toolUseId);
    if (!pendingSkillRead) continue;
    state.pendingSkillReads.delete(result.toolUseId);
    const output = stripLineNumbers(commandStdout(result.text)).trim();
    addDocumentExposures(skillDocumentsFromToolOutput(output, pendingSkillRead.skillPaths), state.addExposure, {
      lineNo, seenAt, source: 'claude_skill_file_read', toolUseId: result.toolUseId, documentIncomplete: false,
    });
  }
  handleToolResult(message.content, state.pendingToolCalls);
}

function isUserTurnBoundary(obj: Record<string, unknown>, agentKind: SkillUsageAgentKind): boolean {
  if (agentKind === 'codex') {
    return obj.type === 'event_msg' && isRecord(obj.payload) && obj.payload.type === 'user_message';
  }
  if (agentKind === 'acp') return obj.role === 'user';
  if (agentKind === 'pi') return obj.type === 'message' && isRecord(obj.message) && obj.message.role === 'user';
  if (obj.type !== 'user' || !isRecord(obj.message)) return false;
  const content = obj.message.content;
  if (containsToolResult(content)) return false;
  return !looksLikeSkillContent(extractText(content));
}

function handleClaudeAssistantMessage(
  message: Record<string, unknown>,
  state: ClaudeTranscriptState,
): void {
  const content = Array.isArray(message.content) ? message.content : [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_use') continue;
    const toolUseId = stringValue(block.id);
    const toolName = stringValue(block.name);
    const input = isRecord(block.input) ? block.input : {};
    if (toolName === 'Skill') {
      const skillName = stringValue(input.skill);
      if (toolUseId && skillName) {
        state.pendingSkillTools.set(toolUseId, { toolUseId, skillName });
      }
      continue;
    }
    trackToolCall(toolUseId, toolName, input, state);
  }
}

function handleCodexRecord(
  obj: Record<string, unknown>,
  lineNo: number,
  seenAt: number,
  state: CodexTranscriptState,
): void {
  if (!isRecord(obj.payload)) return;
  const payload = obj.payload;
  if (obj.type === 'event_msg' && payload.type === 'token_count') {
    return;
  }
  if (obj.type !== 'response_item') return;
  const payloadType = stringValue(payload.type);
  if (payloadType === 'message' && payload.role === 'user') {
    const text = extractText(payload.content);
    if (looksLikeSkillContent(text)) {
      state.addExposure({
        lineNo,
        source: 'codex_skill_injection',
        text,
        toolUseId: null,
        fallbackSkillName: parseSkillTagName(text),
        seenAt,
      });
    }
    return;
  }
  const call = codexToolCall(payload);
  if (call) {
    const runningCellId = call.toolName === 'wait' ? String(call.input.cell_id ?? '') : '';
    const runningRead = state.runningSkillReads.get(runningCellId);
    if (runningRead) {
      state.runningSkillReads.delete(runningCellId);
      state.pendingSkillReads.set(call.callId, runningRead);
      return;
    }
    trackToolCall(call.callId, call.toolName, call.input, state);
    return;
  }
  if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
    const callId = stringValue(payload.call_id);
    const output = codexToolOutputText(payload.output);
    const pendingSkillRead = state.pendingSkillReads.get(callId);
    if (!pendingSkillRead) {
      handleToolResult([{ type: 'tool_result', tool_use_id: callId, content: output.text }], state.pendingToolCalls);
      return;
    }
    state.pendingSkillReads.delete(callId);
    const documents = skillDocumentsFromToolOutput(commandStdout(output.text).trim(), pendingSkillRead.skillPaths);
    const runningCellId = runningScriptCellId(output.text);
    if (documents.length === 0 && runningCellId) {
      state.runningSkillReads.set(runningCellId, pendingSkillRead);
      return;
    }
    addDocumentExposures(documents, state.addExposure, {
      lineNo, seenAt, source: 'codex_skill_file_read', toolUseId: callId, documentIncomplete: !output.complete,
    });
  }
}

function codexToolCall(
  payload: Record<string, unknown>,
): { callId: string; toolName: string; input: Record<string, unknown> } | null {
  const callId = stringValue(payload.call_id);
  const toolName = stringValue(payload.name);
  if (payload.type === 'function_call') {
    return { callId, toolName, input: parseFunctionCallArguments(payload.arguments) };
  }
  if (payload.type === 'local_shell_call') {
    return { callId, toolName: 'shell', input: isRecord(payload.action) ? payload.action : {} };
  }
  if (payload.type !== 'custom_tool_call') return null;
  const script = stringValue(payload.input);
  return {
    callId,
    toolName: toolName === 'exec' && script.includes('tools.exec_command') ? 'exec_command' : toolName,
    input: { script },
  };
}

function handlePiRecord(
  obj: Record<string, unknown>,
  lineNo: number,
  seenAt: number,
  state: TranscriptState,
): void {
  if (obj.type !== 'message' || !isRecord(obj.message)) return;
  const message = obj.message;
  if (message.role === 'user') {
    const injected = PI_SKILL_BLOCK_RE.exec(extractText(message.content));
    if (!injected) return;
    state.addExposure({
      lineNo,
      source: 'pi_skill_injection',
      text: injected[3],
      toolUseId: null,
      fallbackSkillName: injected[1],
      seenAt,
      skillPath: skillDirectoryFromFilePath(injected[2]),
      documentIncomplete: true,
    });
    return;
  }
  if (message.role === 'assistant') {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!isRecord(block) || block.type !== 'toolCall') continue;
      const input = isRecord(block.arguments) ? block.arguments : {};
      trackToolCall(stringValue(block.id), stringValue(block.name), input, state);
    }
    return;
  }
  if (message.role !== 'toolResult') return;
  const toolUseId = stringValue(message.toolCallId);
  const text = extractText(message.content);
  const pendingSkillRead = state.pendingSkillReads.get(toolUseId);
  if (!pendingSkillRead) {
    handleToolResult(
      [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: message.isError }],
      state.pendingToolCalls,
    );
    return;
  }
  state.pendingSkillReads.delete(toolUseId);
  addDocumentExposures(skillDocumentsFromToolOutput(text, pendingSkillRead.skillPaths), state.addExposure, {
    lineNo, seenAt, source: 'pi_skill_file_read', toolUseId, documentIncomplete: isTruncatedToolOutput(text),
  });
}

function handleAcpRecord(
  obj: Record<string, unknown>,
  lineNo: number,
  seenAt: number,
  state: TranscriptState,
): void {
  const toolUseId = stringValue(obj.toolUseId);
  if (obj.role === 'user') {
    const invoked = SKILL_COMMAND_RE.exec(extractText(obj.content))?.[1];
    if (invoked) addAcpInvocation(invoked, null, lineNo, seenAt, state.addExposure);
    return;
  }
  if (obj.role === 'tool_use') {
    const content = isRecord(obj.content) ? obj.content : {};
    const toolName = stringValue(content.toolName);
    const input = isRecord(content.input) ? content.input : {};
    const invoked = toolName === 'Skill' ? SKILL_COMMAND_RE.exec(`/${stringValue(input.skill)}`)?.[1] : null;
    if (invoked) {
      addAcpInvocation(invoked, toolUseId, lineNo, seenAt, state.addExposure);
      return;
    }
    const read = acpSkillRead(toolName, input, content);
    if (toolUseId && read) state.pendingSkillReads.set(toolUseId, read);
    else trackObservedToolCall(toolUseId, content.acpKind === 'execute' ? 'command' : toolName, input, state);
    return;
  }
  if (obj.role !== 'tool_result') return;
  const text = extractText(obj.content);
  const pendingSkillRead = state.pendingSkillReads.get(toolUseId);
  if (!pendingSkillRead) {
    handleToolResult(
      [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: obj.isError }],
      state.pendingToolCalls,
    );
    return;
  }
  state.pendingSkillReads.delete(toolUseId);
  if (obj.isError === true) return;
  const { skillPaths, partial, countsWithoutDocument } = pendingSkillRead;
  const plainText = stripLineNumbers(text);
  const documents = skillDocumentsFromToolOutput(plainText, skillPaths);
  if (documents.length > 0) {
    addDocumentExposures(documents, state.addExposure, {
      lineNo,
      seenAt,
      source: 'acp_skill_file_read',
      toolUseId,
      documentIncomplete: partial || !plainText.trimStart().startsWith('---') || isTruncatedToolOutput(text),
    });
    return;
  }
  if (!countsWithoutDocument) return;
  for (const [index, filePath] of skillPaths.entries()) {
    const skillPath = skillDirectoryFromFilePath(filePath);
    state.addExposure({
      lineNo,
      source: 'acp_skill_file_read',
      text: `Skill file read: ${filePath}`,
      toolUseId,
      fallbackSkillName: basenameWithoutTrailingSlash(skillPath),
      seenAt,
      startExposureGroup: index === 0,
      skillPath,
      documentIncomplete: true,
    });
  }
}

function addAcpInvocation(
  skillName: string,
  toolUseId: string | null,
  lineNo: number,
  seenAt: number,
  addExposure: AddExposure,
): void {
  addExposure({
    lineNo,
    source: toolUseId ? 'acp_skill_tool' : 'acp_skill_invocation',
    text: `Skill invocation: ${skillName}`,
    toolUseId,
    fallbackSkillName: skillName,
    seenAt,
    documentIncomplete: true,
  });
}

function acpSkillRead(
  toolName: string,
  input: Record<string, unknown>,
  content: Record<string, unknown>,
): PendingSkillRead | null {
  const kind = stringValue(content.acpKind);
  if (kind === 'execute' || (!kind && isCommandTool(toolName))) {
    const skillPaths = commandTextsFromToolInput(input).flatMap(skillFilePathsInCommand);
    return skillPaths.length > 0 ? { skillPaths } : null;
  }
  if (kind !== 'read' && !((!kind || kind === 'other') && /\b(?:read|view|open)/i.test(toolName))) return null;
  const locations = (Array.isArray(content.acpLocations) ? content.acpLocations : []).filter(isRecord);
  const declared = [
    ...ACP_PATH_FIELDS.map((field) => stringValue(input[field])),
    ...locations.map((location) => stringValue(location.path)),
  ];
  const skillPaths = uniqueSkillFiles([...declared, ...skillFilePathsInCommand(toolName)]);
  if (skillPaths.length === 0) return null;
  const startLine = Math.max(...[input.offset, input.start_line, input.startLine, input.line, locations[0]?.line]
    .map((value) => Number(value ?? 0) || 0));
  const partial = startLine > 1;
  return { skillPaths, partial: partial || input.limit !== undefined, countsWithoutDocument: !partial };
}

function uniqueSkillFiles(filePaths: string[]): string[] {
  const byName = new Map<string, string>();
  for (const filePath of filePaths) {
    const name = /([^\\/]+)[\\/]+SKILL\.md$/i.exec(filePath)?.[1];
    if (name && !byName.has(name)) byName.set(name, filePath);
  }
  return [...byName.values()];
}

function trackToolCall(
  callId: string,
  toolName: string,
  input: Record<string, unknown>,
  state: TranscriptState,
): void {
  const skillPaths = skillReadPathsFromToolUse(toolName, input);
  if (callId && skillPaths.length > 0) {
    state.pendingSkillReads.set(callId, { skillPaths });
    return;
  }
  trackObservedToolCall(callId, toolName, input, state);
}

function trackObservedToolCall(
  callId: string,
  toolName: string,
  input: Record<string, unknown>,
  state: TranscriptState,
): void {
  const activeExposures = state.activeExposures();
  if (activeExposures.length === 0) return;
  recordToolCall(
    activeExposures,
    callId,
    toolName,
    input,
    state.pendingToolCalls,
    state.repeatedToolSignaturesByExposureId(),
  );
}

function recordToolCall(
  exposures: SkillUsageExposure[],
  callId: string,
  toolName: string,
  input: Record<string, unknown>,
  pendingToolCalls: Map<string, PendingToolCall>,
  repeatedToolSignaturesByExposureId: Map<string, Map<string, number>>,
): void {
  const signature = toolSignature(toolName, input);
  const isCommand = isCommandTool(toolName);
  for (const exposure of exposures) {
    exposure.observation.toolCallCount += 1;
    const repeatedToolSignatures = repeatedToolSignaturesByExposureId.get(exposure.id) ?? new Map<string, number>();
    const seenCount = repeatedToolSignatures.get(signature) ?? 0;
    if (seenCount > 0) exposure.observation.repeatedToolCallCount += 1;
    repeatedToolSignatures.set(signature, seenCount + 1);
    repeatedToolSignaturesByExposureId.set(exposure.id, repeatedToolSignatures);
    if (isCommand) exposure.observation.commandCallCount += 1;
  }
  if (callId) {
    pendingToolCalls.set(callId, {
      toolName,
      signature,
      isCommand,
      exposures: [...exposures],
    });
  }
}

function handleToolResult(
  content: unknown,
  pendingToolCalls: Map<string, PendingToolCall>,
): void {
  for (const result of extractToolResults(content)) {
    const pending = pendingToolCalls.get(result.toolUseId);
    if (!pending) continue;
    pendingToolCalls.delete(result.toolUseId);
    const failed = isFailedToolResult(result.text, result.isError);
    if (failed) {
      for (const exposure of pending.exposures) {
        exposure.observation.toolErrorCount += 1;
        if (pending.isCommand) exposure.observation.commandFailureCount += 1;
      }
    }
  }
}

function extractToolResults(content: unknown): Array<{ toolUseId: string; text: string; isError: boolean }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ toolUseId: string; text: string; isError: boolean }> = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_result') continue;
    out.push({
      toolUseId: stringValue(block.tool_use_id),
      text: extractText(block.content),
      isError: block.is_error === true,
    });
  }
  return out;
}

function containsToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => isRecord(block) && block.type === 'tool_result');
}

function parseSkillContent(text: string): SkillContentParts {
  const rawText = text.trim();
  const tagName = parseSkillTagName(rawText);
  const tagPath = parseSkillTagPath(rawText);
  const unwrapped = stripSkillTagMetadata(unwrapSkillTag(rawText));
  const skillPath = parseBaseDirectory(unwrapped);
  const contentWithoutBase = unwrapped.replace(/^Base directory for this skill:\s*.+(?:\r?\n){1,2}/, '');
  const documentContentForHash = stripSkillArguments(contentWithoutBase).trim();
  const exposureContentForHash = contentWithoutBase.trim();
  return {
    skillPath: skillPath ?? tagPath,
    skillName: parseFrontmatterName(documentContentForHash) ?? tagName,
    documentContentForHash,
    exposureContentForHash,
  };
}

function unwrapSkillTag(text: string): string {
  return text
    .replace(/^<skill(?:\s+name="[^"]+")?>\s*/i, '')
    .replace(/\s*<\/skill>$/i, '')
    .trim();
}

function stripSkillTagMetadata(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(/^<(name|path)>[\s\S]*?<\/\1>\s*/i, '').trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function parseBaseDirectory(text: string): string | null {
  const match = /^Base directory for this skill:\s*(.+)$/m.exec(text);
  return normalizeSkillDirectory(match?.[1]?.trim() || null);
}

function parseSkillTagName(text: string): string | null {
  const attrMatch = /<skill\s+name="([^"]+)"/i.exec(text);
  if (attrMatch?.[1]) return attrMatch[1].trim();
  const childMatch = /<skill(?:\s+[^>]*)?>[\s\S]*?<name>([\s\S]*?)<\/name>/i.exec(text);
  return childMatch?.[1]?.trim() || null;
}

function parseSkillTagPath(text: string): string | null {
  const match = /<skill(?:\s+[^>]*)?>[\s\S]*?<path>([\s\S]*?)<\/path>/i.exec(text);
  const rawPath = match?.[1]?.trim();
  if (!rawPath) return null;
  return skillDirectoryFromFilePath(rawPath);
}

export function parseFrontmatterName(text: string): string | null {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^\uFEFF/, ''));
  if (!match) return null;
  for (const line of match[1].split(/\r?\n/)) {
    const nameMatch = /^name:\s*(.+)$/.exec(line);
    if (nameMatch) return nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return null;
}

function stripSkillArguments(text: string): string {
  return text.replace(/\r?\nARGUMENTS:[\s\S]*$/i, '');
}

function stripSkillFrontmatter(text: string): string {
  if (!/^---[ \t]*\n/.test(text)) return text;
  try {
    const parsed = parseFrontmatterDocument(text, {});
    if (!isRecord(parsed.data)) return text;
    if (!('name' in parsed.data) && !('description' in parsed.data)) return text;
    const body = parsed.content.trim();
    return body || text;
  } catch {
    return stripLooseSkillFrontmatter(text);
  }
}

function stripLooseSkillFrontmatter(text: string): string {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return text;
  let hasSkillField = false;
  for (const line of match[1].split('\n')) {
    if (!line.trim() || /^[ \t]/.test(line) || /^#/.test(line) || /^-[ \t]/.test(line)) continue;
    const keyMatch = /^([A-Za-z0-9_-]+)[ \t]*:/.exec(line);
    if (!keyMatch) return text;
    if (keyMatch[1] === 'name' || keyMatch[1] === 'description') hasSkillField = true;
  }
  if (!hasSkillField) return text;
  const body = text.slice(match[0].length).trim();
  return body || text;
}

function normalizeSkillContent(text: string): string {
  return stripSkillFrontmatter(text.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').trim());
}

function resolveDocumentHash(
  source: SkillUsageExposureSource,
  parts: SkillContentParts,
  documentIncomplete: boolean,
): { skillDocumentHash: string | null; documentHashSource: SkillDocumentHashSource } {
  if (documentIncomplete || !parts.documentContentForHash.trim()) {
    return {
      skillDocumentHash: null,
      documentHashSource: 'unavailable',
    };
  }
  if (isSkillFileReadSource(source)) {
    return {
      skillDocumentHash: hashSkillContent(parts.documentContentForHash),
      documentHashSource: 'transcript_file_read',
    };
  }
  return {
    skillDocumentHash: hashSkillContent(parts.documentContentForHash),
    documentHashSource: 'transcript_skill_content',
  };
}

function isSkillFileReadSource(source: SkillUsageExposureSource): boolean {
  return source.endsWith('_skill_file_read');
}

function looksLikeSkillContent(text: string): boolean {
  return /Base directory for this skill:/i.test(text) || /<skill(?:\s+name="[^"]+")?>/i.test(text);
}

function skillPathSegments(skillPath: string | null): string[] {
  if (!skillPath) return [];
  return skillPath.split(/[\\/]+/).filter(Boolean);
}

function pluginNamespaceFromSkillPath(skillPath: string | null): string | null {
  const segments = skillPathSegments(skillPath);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment.toLowerCase() === 'shared-system-skills')) {
    return 'cindy';
  }
  if (segments.at(-2)?.toLowerCase() !== 'skills') return null;
  const parent = segments.at(-3);
  const grandParent = segments.at(-4)?.toLowerCase();
  if (!parent) return null;
  if (
    grandParent === 'managed-agent-skills'
    || (grandParent === 'plugins' && parent.toLowerCase() !== 'cache')
    || /^cindy-claude-skills-/i.test(grandParent ?? '')
  ) {
    return parent;
  }
  if (
    segments.at(-7)?.toLowerCase() === 'plugins'
    && segments.at(-6)?.toLowerCase() === 'cache'
    && segments.at(-4)
  ) {
    return segments.at(-4) ?? null;
  }
  return null;
}

function isUnscopedSkillPath(skillPath: string | null): boolean {
  const segments = skillPathSegments(skillPath);
  if (segments.at(-2)?.toLowerCase() !== 'skills') return false;
  const parent = segments.at(-3)?.toLowerCase();
  if (parent === '.claude' || parent === '.agents' || parent === '.codex' || parent === '.pi') {
    return true;
  }
  return parent === 'agent' && segments.at(-4)?.toLowerCase() === '.pi';
}

function pendingSkillCandidateName(parts: SkillContentParts): string | null {
  const baseName = parts.skillName ?? basenameWithoutTrailingSlash(parts.skillPath);
  if (!baseName) return null;
  const pluginNamespace = pluginNamespaceFromSkillPath(parts.skillPath);
  if (pluginNamespace) return `${pluginNamespace}:${baseName}`;
  if (isUnscopedSkillPath(parts.skillPath) || parts.skillName) return baseName;
  return null;
}

function pendingSkillForContent(
  text: string,
  pendingSkillTools: Map<string, PendingSkillTool>,
): PendingSkillTool | null {
  const candidate = pendingSkillCandidateName(parseSkillContent(text));
  if (candidate) {
    for (const pending of pendingSkillTools.values()) {
      if (pending.skillName === candidate) return pending;
    }
  }
  const firstPending = pendingSkillTools.values().next().value;
  return firstPending ?? null;
}

function skillReadPathsFromToolUse(toolName: string, input: Record<string, unknown>): string[] {
  const filePath = stringValue(input.file_path) || stringValue(input.path);
  if (/SKILL\.md$/i.test(filePath)) return [filePath];
  if (!isCommandTool(toolName)) return [];
  return commandTextsFromToolInput(input).flatMap(skillFilePathsInCommand);
}

function addDocumentExposures(
  documents: Array<{ text: string; skillName: string | null }>,
  addExposure: AddExposure,
  params: Omit<ExposureInput, 'text' | 'fallbackSkillName' | 'startExposureGroup' | 'skillPath'>,
): void {
  for (const [index, document] of documents.entries()) {
    addExposure({
      ...params,
      text: document.text,
      fallbackSkillName: document.skillName,
      startExposureGroup: index === 0,
    });
  }
}

function skillDocumentsFromToolOutput(
  output: string,
  skillPaths: string[],
): Array<{ text: string; skillName: string | null }> {
  const documents = splitSkillDocuments(output);
  return documents.map((content, index) => {
    const skillName = parseFrontmatterName(content);
    const pathForDocument = skillPaths.find((filePath) => (
      basenameWithoutTrailingSlash(skillDirectoryFromFilePath(filePath)) === skillName
    )) ?? skillPaths[index] ?? null;
    const text = pathForDocument && !pathForDocument.includes('$')
      ? `Base directory for this skill: ${skillDirectoryFromFilePath(pathForDocument)}\n\n${content}`
      : content;
    return { text, skillName };
  });
}

function stripLineNumbers(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+(?:\t|→)/, ''))
    .join('\n');
}

function commandStdout(output: string): string {
  const normalized = output.replace(/\r\n/g, '\n');
  const marker = '\nOutput:\n';
  const index = normalized.indexOf(marker);
  return index >= 0 ? normalized.slice(index + marker.length) : normalized;
}

function splitSkillDocuments(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '---') continue;
    let hasName = false;
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
      const line = lines[j].trim();
      if (line === '---') break;
      if (/^name:\s*.+/.test(line)) {
        hasName = true;
        break;
      }
    }
    if (hasName) starts.push(i);
  }
  return starts
    .map((start, index) => {
      const end = starts[index + 1] ?? lines.length;
      return lines.slice(start, end).join('\n').trim();
    })
    .filter(Boolean);
}

function toolSignature(toolName: string, input: Record<string, unknown>): string {
  const target =
    stringValue(input.file_path) ||
    stringValue(input.path) ||
    stringValue(input.command) ||
    JSON.stringify(input);
  return `${toolName}:${target}`;
}

function isCommandTool(toolName: string): boolean {
  return /(?:bash|shell|powershell|command)/i.test(toolName);
}

function isFailedToolResult(text: string, isError: boolean): boolean {
  if (isError) return true;
  if (/^Script (?:failed|terminated)\b/.test(text)) return true;
  const exitCode = /(?:Exit code:|Process exited with code)\s*(-?\d+)/i.exec(text);
  if (exitCode) return Number(exitCode[1]) !== 0;
  return false;
}

function parseFunctionCallArguments(argumentsValue: unknown): Record<string, unknown> {
  if (isRecord(argumentsValue)) return argumentsValue;
  if (typeof argumentsValue !== 'string') return {};
  const parsed = parseJsonObject(argumentsValue);
  return parsed ?? {};
}

function createEmptyObservation(): SkillUsageObservation {
  return {
    toolCallCount: 0,
    repeatedToolCallCount: 0,
    toolErrorCount: 0,
    commandCallCount: 0,
    commandFailureCount: 0,
  };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    if (typeof block.text === 'string') {
      parts.push(block.text);
    } else if (typeof block.content === 'string') {
      parts.push(block.content);
    } else if (Array.isArray(block.content)) {
      parts.push(extractText(block.content));
    }
  }
  return parts.filter(Boolean).join('\n\n');
}

function makeExposureId(
  rawFilePath: string,
  sessionId: string,
  lineNo: number,
  toolUseId: string | null,
  skillName: string,
): string {
  return sha256(`${rawFilePath}:${sessionId}:${lineNo}:${toolUseId ?? ''}:${skillName}`).slice(0, 32);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function basenameWithoutTrailingSlash(value: string | null): string | null {
  if (!value) return null;
  const normalized = stripTrailingPathSeparators(value);
  return path.win32.basename(normalized) || path.posix.basename(normalized) || null;
}

function normalizeSkillDirectory(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^[a-z]:[\\/]?$/i.test(trimmed) || /^[\\/]+$/.test(trimmed)) return trimmed;
  return stripTrailingPathSeparators(trimmed);
}

function skillDirectoryFromFilePath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/SKILL\.md$/i.test(trimmed)) return normalizeSkillDirectory(trimmed);
  const dirname = /\\/.test(trimmed) ? path.win32.dirname(trimmed) : path.posix.dirname(trimmed);
  return normalizeSkillDirectory(dirname);
}

function timestampFromIso(raw: string): number {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
