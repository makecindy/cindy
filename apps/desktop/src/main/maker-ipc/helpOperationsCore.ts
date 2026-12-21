import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createId } from '@paralleldrive/cuid2';

import type { AgentKind, Maker, OneShotOptions } from '@cindy/maker-core';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type {
  HelpAnswerResult,
  HelpAskRequest,
  HelpFeedbackDraft,
  HelpFeedbackDraftInput,
  HelpLocale,
  HelpMessage,
  HelpTabId,
} from '../../shared/helpTypes.js';
import { truncateHelpHistory } from '../../shared/helpTypes.js';
import { HELP_KNOWLEDGE, type HelpKnowledgeDoc } from './helpKnowledge.generated.js';

const log = createLogger('maker-ipc/help');

const ALLOWED_TABS = new Set<HelpTabId>([
  'general',
  'appearance',
  'personalization',
  'api-keys',
  'providers',
  'voice-input',
  'import',
  'connections',
  'im-bot',
  'about',
  'ghosts',
  'remote-control',
]);

const HELP_INDEX = HELP_KNOWLEDGE.map(({ id, title, summary }) => ({ id, title, summary }));
const KNOWN_DOC_IDS: ReadonlySet<string> = new Set(HELP_KNOWLEDGE.map((d) => d.id));
const MAX_ROUTED_DOCS = 2;

const ACTION_TAB_MENU: ReadonlyArray<{ tab: HelpTabId; purpose: string }> = (() => {
  const byTab = new Map<HelpTabId, string>();
  for (const d of HELP_KNOWLEDGE) {
    if (d.tab && !byTab.has(d.tab)) byTab.set(d.tab, d.summary);
  }
  return [...byTab].map(([tab, purpose]) => ({ tab, purpose }));
})();

const ACTION_TAG_RE = /<action\s+tab="([a-z-]+)"\s*\/?>/i;
const ACTION_TAG_STRIP_RE = /<action\s+tab="[a-z-]+"\s*\/?>/gi;

const LOCALE_NAME: Record<HelpLocale, string> = {
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',

  "es": "Spanish",
  "fr": "French",
  "de": "German",
  "pt-PT": "European Portuguese",
  "pt-BR": "Brazilian Portuguese",
  "id": "Indonesian",
  "th": "Thai",
  "zh-Hant-x-lzh": "Classical Chinese (文言) in Traditional characters, keeping UI names exactly as shown in the app",
  "zh-Hans-x-lzh": "Classical Chinese (文言) in Simplified characters, keeping UI names exactly as shown in the app",
};

type HelpOneShotTarget = {
  agentKind: AgentKind | null;
  options: OneShotOptions;
};

export function normalizeLocale(locale: unknown): HelpLocale {
  return locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en' || locale === 'ja' || locale === 'ko' || locale === 'es' || locale === 'fr' || locale === 'de' || locale === 'pt-PT' || locale === 'pt-BR' || locale === 'th' || locale === 'zh-Hant-x-lzh' || locale === 'zh-Hans-x-lzh'
    ? locale
    : 'en';
}

function renderTranscript(history: HelpMessage[]): string {
  return history
    .map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content.trim()}`)
    .join('\n');
}

export function buildRouterPrompt(history: HelpMessage[]): string {
  const topics = HELP_INDEX.map((d) => `- ${d.id}: ${d.title} — ${d.summary}`).join('\n');
  return [
    `You route a product help question to the most relevant help topics for ${BRAND_NAME}.`,
    'Available topics (id: title — summary):',
    topics,
    '',
    'Output the ids of the 1-2 most relevant topics, comma-separated (e.g. "api-keys, integrations").',
    'If none are relevant, output exactly: NONE',
    'Output ids only — no other text.',
    '',
    'Conversation so far:',
    renderTranscript(history),
  ].join('\n');
}

export function parseRouterOutput(raw: string, knownIds: ReadonlySet<string>): string[] {
  const trimmed = raw.trim();
  if (!trimmed || /^none$/i.test(trimmed)) return [];
  const out: string[] = [];
  for (const token of trimmed.split(/[\s,]+/)) {
    const id = token.trim().toLowerCase();
    if (knownIds.has(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_ROUTED_DOCS) break;
  }
  return out;
}

export function buildHelpPrompt(
  history: HelpMessage[],
  locale: HelpLocale,
  agentKind: AgentKind | null,
  docs: HelpKnowledgeDoc[],
): string {
  const lengthHint =
    agentKind === 'codex'
      ? 'Keep your answer under 3 short sentences. Do not use bulleted lists.'
      : '';
  const tabLines = ACTION_TAB_MENU.map((c) => `- ${c.tab} -> ${c.purpose}`).join('\n');
  const hasDocs = docs.length > 0;
  const knowledge = hasDocs
    ? docs.map((d) => `### ${d.title}\n${d.content.trim()}`).join('\n\n')
    : HELP_INDEX.map((d) => `- ${d.title}: ${d.summary}`).join('\n');
  const knowledgeHeader = hasDocs
    ? 'Answer using ONLY the product knowledge below. If it does not cover the question, say you are not sure.'
    : 'Only short topic summaries are available below (no detail). If you are not sure, say so and point to the closest area.';
  return [
    `You are the built-in product help assistant for ${BRAND_NAME} desktop.`,
    'The user is already inside the app — never explain download or login steps unless explicitly asked.',
    '',
    knowledgeHeader,
    'Product knowledge:',
    knowledge,
    '',
    'Settings tabs you may link to (ONLY these ids):',
    tabLines,
    'If your answer involves one of those tabs, end your reply with exactly: <action tab="<id>" />',
    'Do not invent tab ids. Do not emit multiple action tags.',
    '',
    'Rules:',
    `- Reply in ${LOCALE_NAME[locale]}.`,
    '- Keep replies short (a few sentences). Use a bullet list only when truly necessary.',
    '- If the user pushes back on a previous answer, treat the latest user message as authoritative and correct yourself.',
    '- Do not invent features or third-party integrations that are not in the product knowledge above.',
    ...(lengthHint ? [lengthHint] : []),
    '',
    'Conversation so far:',
    renderTranscript(history),
  ].join('\n');
}

export function parseAssistantOutput(raw: string): HelpAnswerResult {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'no-answer' };
  const match = trimmed.match(ACTION_TAG_RE);
  const answer = trimmed.replace(ACTION_TAG_STRIP_RE, '').trim();
  if (!answer) return { kind: 'no-answer' };
  if (match && ALLOWED_TABS.has(match[1] as HelpTabId)) {
    return { kind: 'ai', answer, action: { kind: 'settings-tab', tab: match[1] as HelpTabId } };
  }
  return { kind: 'ai', answer };
}

function isValidHistory(messages: unknown): messages is HelpMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (const m of messages) {
    if (!m || typeof m !== 'object') return false;
    const { role, content } = m as HelpMessage;
    if (role !== 'user' && role !== 'assistant') return false;
    if (typeof content !== 'string') return false;
  }
  return (messages[messages.length - 1] as HelpMessage).role === 'user';
}

export async function pickHelpAgent(
  maker: Pick<Maker, 'listAvailableAgents' | 'getAgentAuthState'>,
  preferredAgent: AgentKind | null,
  agentSupportsOneShot: (agentKind: AgentKind) => boolean,
): Promise<AgentKind | null> {
  const candidates: AgentKind[] = preferredAgent
    ? [...new Set<AgentKind>([preferredAgent, 'claude-code', 'codex', 'pi'])]
    : ['claude-code', 'codex', 'pi'];
  const ordered = candidates.filter((agentKind) => agentSupportsOneShot(agentKind));
  const available = new Set(maker.listAvailableAgents());
  for (const agentKind of ordered) {
    if (!available.has(agentKind)) continue;
    try {
      const auth = await maker.getAgentAuthState(agentKind);
      if (auth.authenticated) return agentKind;
    } catch (err) {
      log.debug('help auth probe failed', { agentKind, error: String(err) });
    }
  }
  return null;
}

function buildOneShotOptions(agentKind: AgentKind): OneShotOptions {
  if (agentKind === 'claude-code') {
    return {
      model: 'claude-haiku-4-5',
      maxTokens: 220,
      timeoutMs: 20_000,
    };
  }
  return { timeoutMs: 20_000 };
}

async function pickHelpOneShotTarget(
  ports: HelpAskPorts,
  preferredAgent: AgentKind | null,
): Promise<HelpOneShotTarget> {
  const agentKind = await pickHelpAgent(ports.maker, preferredAgent, ports.agentSupportsOneShot);
  if (!agentKind) {
    return {
      agentKind: null,
      options: {
        timeoutMs: 20_000,
      },
    };
  }
  return {
    agentKind,
    options: buildOneShotOptions(agentKind),
  };
}

export interface HelpUtilityText {
  ok: boolean;
  text?: string;
  providerId?: string;
  model?: string;
  transport?: string;
}

export interface HelpAskPorts {
  maker: Pick<Maker, 'listAvailableAgents' | 'getAgentAuthState' | 'oneShot'>;
  agentSupportsOneShot(agentKind: AgentKind): boolean;
  readOwnerScopeKey(): string;
  isBoundaryPending(): boolean;
  readAuxiliaryChain(): { source: string; snapshot: string };
  readRecentSessionAgent(): Promise<AgentKind | null>;
  requestUtilityText(prompt: string, options: OneShotOptions & {
    source: 'help';
    beforeDispatch: () => Promise<boolean>;
  }): Promise<HelpUtilityText>;
  isAgentOneShotRouteDisabled(agentKind: AgentKind, model?: string): Promise<boolean>;
}

export function createHelpAsk(ports: HelpAskPorts) {
  const isScopeCurrent = (scopeKey: string, chainSnapshot: string, assertCurrent: () => void): boolean => {
    try {
      assertCurrent();
      return !ports.isBoundaryPending()
        && ports.readOwnerScopeKey() === scopeKey
        && ports.readAuxiliaryChain().snapshot === chainSnapshot;
    } catch {
      return false;
    }
  };

  async function askOnce(
    prompt: string,
    target: HelpOneShotTarget,
    routeLimits: OneShotOptions | null,
    isCurrent: () => boolean,
  ): Promise<string | null> {
    const chain = ports.readAuxiliaryChain();
    const utility = await ports.requestUtilityText(prompt, {
      ...(routeLimits ?? target.options),
      source: 'help',
      beforeDispatch: async () => isCurrent(),
    });
    if (!isCurrent()) return null;
    let raw = utility.ok ? utility.text ?? '' : '';
    const beforeSessionAgentDispatch = async (route?: { model?: string }) => {
      if (!target.agentKind || !isCurrent()) return false;
      if (await ports.isAgentOneShotRouteDisabled(target.agentKind, target.options.model ?? route?.model)) return false;
      return isCurrent();
    };
    if (!raw && chain.source === 'auto' && target.agentKind && await beforeSessionAgentDispatch()) {
      raw = await ports.maker.oneShot(target.agentKind, prompt, {
        source: 'help',
        ...target.options,
        ...routeLimits,
        beforeDispatch: beforeSessionAgentDispatch,
      });
    }
    if (!isCurrent()) return null;
    if (utility.ok && !routeLimits) {
      log.debug('help ask used utility model', {
        provider: utility.providerId,
        model: utility.model,
        transport: utility.transport,
      });
    }
    return raw;
  }

  async function routeHelpTopics(target: HelpOneShotTarget, history: HelpMessage[], isCurrent: () => boolean) {
    if (HELP_KNOWLEDGE.length === 0) return [];
    try {
      const raw = await askOnce(buildRouterPrompt(history), target, { maxTokens: 30, timeoutMs: 12_000 }, isCurrent);
      return raw === null ? [] : parseRouterOutput(raw, KNOWN_DOC_IDS);
    } catch (err) {
      log.debug('help route failed', { error: String(err) });
      return [];
    }
  }

  return async function ask(request: unknown, assertCurrent: () => void = () => {}): Promise<HelpAnswerResult> {
    const req = (request ?? {}) as Partial<HelpAskRequest>;
    if (!isValidHistory(req.messages)) return { kind: 'no-answer' };
    const locale = normalizeLocale(req.locale);
    try {
      assertCurrent();
      const ownerScopeKey = ports.readOwnerScopeKey();
      const auxiliaryChainSnapshot = ports.readAuxiliaryChain().snapshot;
      const isCurrent = () => isScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot, assertCurrent);
      const target = await pickHelpOneShotTarget(ports, await ports.readRecentSessionAgent());
      if (!isCurrent()) return { kind: 'no-answer' };
      const history = truncateHelpHistory(req.messages);
      const routedIds = await routeHelpTopics(target, history, isCurrent);
      const docs = HELP_KNOWLEDGE.filter((d) => routedIds.includes(d.id));
      const raw = await askOnce(buildHelpPrompt(history, locale, target.agentKind, docs), target, null, isCurrent);
      return raw === null ? { kind: 'no-answer' } : parseAssistantOutput(raw);
    } catch (err) {
      log.warn('help ask failed', { error: String(err) });
      return { kind: 'no-answer' };
    }
  };
}

const VALID_LOCALES: ReadonlySet<HelpLocale> = new Set<HelpLocale>(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id', 'th', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh']);

function isDraftRecord(value: unknown): value is HelpFeedbackDraft {
  if (!value || typeof value !== 'object') return false;
  const d = value as HelpFeedbackDraft;
  return (
    typeof d.id === 'string' &&
    typeof d.question === 'string' &&
    typeof d.answer === 'string' &&
    typeof d.title === 'string' &&
    typeof d.body === 'string' &&
    typeof d.locale === 'string' &&
    typeof d.createdAt === 'string'
  );
}

export function validateHelpFeedbackInput(raw: unknown): HelpFeedbackDraftInput {
  if (!raw || typeof raw !== 'object') {
    throwIpcError('INVALID_PARAMS', 'feedback input required');
  }
  const i = raw as Partial<HelpFeedbackDraftInput>;
  if (typeof i.question !== 'string' || i.question.trim().length === 0) {
    throwIpcError('INVALID_PARAMS', 'question required (non-empty string)');
  }
  if (typeof i.answer !== 'string') {
    throwIpcError('INVALID_PARAMS', 'answer required (string, may be empty)');
  }
  if (typeof i.title !== 'string' || i.title.trim().length === 0) {
    throwIpcError('INVALID_PARAMS', 'title required (non-empty string)');
  }
  if (typeof i.body !== 'string') {
    throwIpcError('INVALID_PARAMS', 'body required (string)');
  }
  if (typeof i.locale !== 'string' || !VALID_LOCALES.has(i.locale as HelpLocale)) {
    throwIpcError('INVALID_PARAMS', `invalid locale (got ${String(i.locale)})`);
  }
  return {
    question: i.question,
    answer: i.answer,
    title: i.title,
    body: i.body,
    locale: i.locale as HelpLocale,
  };
}

export function createHelpFeedbackDrafts(ports: { file(): string; now?(): Date }) {
  const now = ports.now ?? (() => new Date());
  let writeLock: Promise<unknown> = Promise.resolve();

  async function quarantineCorrupted(file: string, rawContent: string, reason: string, assertWritable: () => void) {
    const backup = `${file}.corrupted-${now().toISOString().replace(/[:.]/g, '-')}`;
    try {
      assertWritable();
      await fs.writeFile(backup, rawContent, { encoding: 'utf-8', flag: 'wx' });
      log.warn('readAll: corrupted draft file quarantined', { backup, reason });
    } catch (err) {
      log.warn('readAll: quarantine write failed (proceeding with empty list anyway)', {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function readAll(file: string, assertWritable: () => void): Promise<HelpFeedbackDraft[]> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      log.warn('readAll: file read failed', { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isDraftRecord);
      await quarantineCorrupted(file, raw, 'not-an-array', assertWritable);
    } catch (err) {
      await quarantineCorrupted(file, raw, err instanceof Error ? err.message : String(err), assertWritable);
    }
    assertWritable();
    return [];
  }

  async function create(
    raw: unknown,
    assertWritable: () => void = () => {},
    assertDeliverable: () => void = assertWritable,
  ): Promise<HelpFeedbackDraft> {
    const input = validateHelpFeedbackInput(raw);
    assertWritable();
    const run = writeLock.then(async () => {
      assertWritable();
      const file = ports.file();
      const existing = await readAll(file, assertWritable);
      const draft: HelpFeedbackDraft = { ...input, id: createId(), createdAt: now().toISOString() };
      const staged = `${file}.${randomUUID()}.tmp`;
      try {
        assertWritable();
        await fs.writeFile(staged, JSON.stringify([...existing, draft], null, 2), { encoding: 'utf-8', flag: 'wx' });
        assertWritable();
        await fs.rename(staged, file);
      } finally {
        await fs.rm(staged, { force: true });
      }
      assertDeliverable();
      log.info('feedback draft saved', {
        id: draft.id,
        locale: draft.locale,
        titleLen: draft.title.length,
        bodyLen: draft.body.length,
      });
      return draft;
    });
    writeLock = run.catch(() => undefined);
    return run;
  }

  return { create };
}
