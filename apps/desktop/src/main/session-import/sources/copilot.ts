/**
 * GitHub Copilot 来源适配器（换引擎续做）：同时覆盖 Copilot CLI 与 VS Code Copilot Chat。
 *
 * - CLI：`~/.copilot/session-state/<id>/events.jsonl`（同级 `workspace.yaml` 含 cwd 与 summary）
 *   及扁平 `~/.copilot/session-state/<id>.jsonl`；
 * - VS Code Chat：`<VS Code>/User/workspaceStorage/<hash>/chatSessions/*.json`（通过同级
 *   `workspace.json` 的 `folder` URI 还原精确工作目录）。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  dirExists,
  editorWorkspaceStorageDirs,
  envDir,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  isRecord,
  makeTitle,
  parseMaybeJson,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
} from './common.js';

type CopilotLocator =
  | { kind: 'cli'; file: string }
  | { kind: 'vscode'; file: string };

const VSCODE_PRODUCTS = ['Code', 'Code - Insiders', 'VSCodium'] as const;

function copilotSessionStateDir(homeDir: string): string {
  return envDir('COPILOT_SESSION_STATE_DIR', homeDir)
    ?? path.join(envDir('COPILOT_HOME', homeDir) ?? path.join(homeDir, '.copilot'), 'session-state');
}

async function readWorkspaceYaml(dir: string): Promise<{ cwd: string | null; summary: string; createdAt: number; updatedAt: number }> {
  const raw = await fsp.readFile(path.join(dir, 'workspace.yaml'), 'utf8').catch(() => '');
  if (!raw) return { cwd: null, summary: '', createdAt: 0, updatedAt: 0 };
  const field = (name: string): string => {
    const m = raw.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'));
    if (!m?.[1]) return '';
    return m[1].trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
  };
  const cwd = field('cwd') || field('git_root') || null;
  return {
    cwd,
    summary: field('summary') || field('title'),
    createdAt: toMs(field('created_at')),
    updatedAt: toMs(field('updated_at')),
  };
}

async function headCli(file: string): Promise<{ id: string; cwd: string; title: string; firstAt: number; hasContent: boolean }> {
  let id = '';
  let cwd = '';
  let title = '';
  let firstAt = 0;
  let hasContent = false;
  let lines = 0;
  for await (const line of readLines(file, { maxBytes: 256 * 1024 })) {
    lines += 1;
    if (lines > 250 && title && cwd) break;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const type = str(obj.type);
    const data = isRecord(obj.data) ? obj.data : obj;
    firstAt = firstAt || toMs(obj.timestamp ?? data.startTime);
    if (type === 'session.start') {
      id = id || firstNonEmpty(data.sessionId, obj.sessionId);
      const ctxObj = isRecord(data.context) ? data.context : {};
      cwd = cwd || firstNonEmpty(ctxObj.cwd, ctxObj.gitRoot, data.cwd);
    } else if (type === 'user.message' || type === 'user') {
      const text = firstNonEmpty(data.content, data.text, data.prompt);
      if (text) {
        hasContent = true;
        if (!title) title = makeTitle(text, '');
      }
    } else if (type === 'assistant.message' || type === 'assistant') {
      if (firstNonEmpty(data.content, data.text)) hasContent = true;
    }
  }
  return { id, cwd, title, firstAt, hasContent };
}

async function readVsCodeWorkspaceFolder(workspaceDir: string): Promise<string | null> {
  const raw = await fsp.readFile(path.join(workspaceDir, 'workspace.json'), 'utf8').catch(() => '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const folder = firstNonEmpty(parsed.folder, parsed.workspace);
    return folder ? fileUriToPath(folder) : null;
  } catch {
    return null;
  }
}

function extractVsCodeSessionMessages(doc: Record<string, unknown>): NormalizedMessage[] {
  const requests = Array.isArray(doc.requests) ? doc.requests : [];
  const out: NormalizedMessage[] = [];
  let seq = 0;
  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    if (!isRecord(req)) continue;
    const createdAt = toMs(req.timestamp) || toMs(doc.creationDate);
    const msg = isRecord(req.message) ? req.message : {};
    const userText = cleanUserText(firstNonEmpty(msg.text, req.message)).trim();
    if (userText) {
      out.push({ key: `r${i}-u`, role: 'user', content: userText, createdAt });
    }
    const response = Array.isArray(req.response) ? req.response : [];
    const assistantParts: string[] = [];
    const flushAssistant = () => {
      const joined = assistantParts.join('').trim();
      assistantParts.length = 0;
      if (joined) out.push({ key: `r${i}-a${seq++}`, role: 'assistant', content: joined, createdAt });
    };
    for (const chunk of response) {
      if (typeof chunk === 'string') {
        assistantParts.push(chunk);
        continue;
      }
      if (!isRecord(chunk)) continue;
      const kind = str(chunk.kind);
      if (kind === 'thinking') {
        flushAssistant();
        const text = firstNonEmpty(chunk.value, chunk.text);
        if (text) out.push({ key: `r${i}-th${seq++}`, role: 'thinking', content: { text, durationMs: 0, isRedacted: false }, createdAt });
      } else if (kind === 'toolInvocationSerialized') {
        flushAssistant();
        const toolUseId = firstNonEmpty(chunk.toolCallId, chunk.id) || `cop-${i}-${seq++}`;
        const toolName = firstNonEmpty(chunk.toolId, chunk.toolName, chunk.invocationMessage) || 'tool';
        out.push({
          key: `r${i}-tu${seq++}`,
          role: 'tool_use',
          content: { toolUseId, toolName, input: chunk.toolSpecificData ?? chunk.input ?? null },
          toolUseId,
          createdAt,
        });
        const resultText = stringifyOutput(chunk.resultDetails ?? chunk.result);
        if (resultText) {
          out.push({ key: `r${i}-tr${seq++}`, role: 'tool_result', content: resultText, toolUseId, createdAt });
        }
      } else if (typeof chunk.value === 'string' && (!kind || kind === 'markdownContent' || kind === 'text')) {
        assistantParts.push(chunk.value);
      }
    }
    flushAssistant();
  }
  return out;
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;

  // 1. Copilot CLI (~/.copilot/session-state)
  const cliDir = copilotSessionStateDir(ctx.homeDir);
  if (await dirExists(cliDir)) {
    const files = await walkFiles(cliDir, (name) => name === 'events.jsonl' || name.endsWith('.jsonl'), { maxDepth: 2 });
    for (const f of files) {
      if (f.size === 0) continue;
      const parentDir = path.dirname(f.file);
      const isNested = path.basename(f.file) === 'events.jsonl' && parentDir !== cliDir;
      const fallbackId = isNested ? path.basename(parentDir) : path.basename(f.file, '.jsonl');
      try {
        const [ws, head] = await Promise.all([
          isNested ? readWorkspaceYaml(parentDir) : Promise.resolve({ cwd: null, summary: '', createdAt: 0, updatedAt: 0 }),
          headCli(f.file),
        ]);
        if (!head.hasContent) continue;
        const id = `cli-${head.id || fallbackId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const title = makeTitle(firstNonEmpty(ws.summary, head.title), '') || 'GitHub Copilot';
        const cwd = ws.cwd || head.cwd || null;
        sessions.push({
          source: 'copilot',
          sourceSessionId: id,
          title,
          cwd,
          createdAt: ws.createdAt || head.firstAt || Math.floor(f.mtimeMs),
          updatedAt: Math.max(ws.updatedAt, Math.floor(f.mtimeMs)),
          archived: false,
          sizeBytes: f.size,
          locator: JSON.stringify({ kind: 'cli', file: f.file } satisfies CopilotLocator),
          dialogue: !cwd,
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }

  // 2. VS Code Copilot Chat (workspaceStorage/*/chatSessions/*.json)
  for (const wsRoot of editorWorkspaceStorageDirs(ctx.homeDir, VSCODE_PRODUCTS)) {
    if (!(await dirExists(wsRoot))) continue;
    const files = await walkFiles(
      wsRoot,
      (name, full) => name.endsWith('.json') && full.includes(`${path.sep}chatSessions${path.sep}`),
      { maxDepth: 3 },
    );
    const folderCache = new Map<string, string | null>();
    for (const f of files) {
      if (f.size === 0 || f.size > 32 * 1024 * 1024) continue;
      const workspaceDir = path.dirname(path.dirname(f.file));
      if (!folderCache.has(workspaceDir)) folderCache.set(workspaceDir, await readVsCodeWorkspaceFolder(workspaceDir));
      try {
        const raw = await fsp.readFile(f.file, 'utf8');
        const doc = JSON.parse(raw) as unknown;
        if (!isRecord(doc)) continue;
        const requests = Array.isArray(doc.requests) ? doc.requests : [];
        if (requests.length === 0) continue;
        const firstReq = isRecord(requests[0]) ? requests[0] : {};
        const firstMsg = isRecord(firstReq.message) ? firstReq.message : {};
        const title = makeTitle(firstNonEmpty(doc.customTitle, firstMsg.text, firstReq.message), '');
        if (!title) continue;
        const rawId = firstNonEmpty(doc.sessionId, path.basename(f.file, '.json'));
        const id = `vsc-${rawId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const cwd = folderCache.get(workspaceDir) ?? null;
        sessions.push({
          source: 'copilot',
          sourceSessionId: id,
          title,
          cwd,
          createdAt: toMs(doc.creationDate) || Math.floor(f.mtimeMs),
          updatedAt: Math.max(toMs(doc.lastMessageDate), Math.floor(f.mtimeMs)),
          archived: false,
          sizeBytes: f.size,
          locator: JSON.stringify({ kind: 'vscode', file: f.file } satisfies CopilotLocator),
          dialogue: !cwd,
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }

  return { sessions, internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as CopilotLocator;
  if (!(await fileExists(loc.file))) return;
  if (loc.kind === 'vscode') {
    const raw = await fsp.readFile(loc.file, 'utf8');
    ctx.onBytes?.(Buffer.byteLength(raw));
    const doc = JSON.parse(raw) as unknown;
    if (!isRecord(doc)) return;
    for (const msg of extractVsCodeSessionMessages(doc)) {
      if (ctx.signal?.aborted) return;
      yield msg;
    }
    return;
  }

  let lineNo = 0;
  let toolSeq = 0;
  for await (const line of readLines(loc.file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const type = str(obj.type);
    const data = isRecord(obj.data) ? obj.data : obj;
    const createdAt = toMs(obj.timestamp ?? data.timestamp);
    let part = 0;
    if (type === 'user.message' || type === 'user') {
      const text = cleanUserText(firstNonEmpty(data.content, data.text, data.prompt)).trim();
      if (text) yield { key: `${lineNo}-${part++}`, role: 'user', content: text, createdAt };
    } else if (type === 'assistant.message' || type === 'assistant') {
      const thinking = firstNonEmpty(data.reasoningText, data.thinking);
      if (thinking) {
        yield { key: `${lineNo}-${part++}`, role: 'thinking', content: { text: thinking, durationMs: 0, isRedacted: false }, createdAt };
      }
      const text = firstNonEmpty(data.content, data.text);
      if (text) yield { key: `${lineNo}-${part++}`, role: 'assistant', content: text, createdAt };
      const calls = Array.isArray(data.toolRequests) ? data.toolRequests : Array.isArray(data.tool_calls) ? data.tool_calls : [];
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const toolUseId = firstNonEmpty(call.toolCallId, call.id) || `cop-${lineNo}-${toolSeq++}`;
        yield {
          key: `${lineNo}-${part++}`,
          role: 'tool_use',
          content: {
            toolUseId,
            toolName: firstNonEmpty(call.name, call.toolName) || 'tool',
            input: parseMaybeJson(call.arguments ?? call.input),
          },
          toolUseId,
          createdAt,
        };
      }
    } else if (type === 'tool.execution_complete' || type === 'tool.result') {
      const toolUseId = firstNonEmpty(data.toolCallId, data.tool_call_id, data.id);
      const res = isRecord(data.result) ? data.result.content ?? data.result.output ?? data.result : data.content ?? data.output;
      const output = stringifyOutput(res);
      if (toolUseId && output) {
        yield { key: `${lineNo}-${part++}`, role: 'tool_result', content: output, toolUseId, createdAt };
      }
    }
  }
}

export const copilotAdapter: SourceAdapter = { id: 'copilot', label: 'GitHub Copilot', list, read };
