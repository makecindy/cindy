import { ipcMain } from 'electron';
import { and, desc, inArray, ne } from 'drizzle-orm';

import type { AgentKind, Maker, OneShotOptions } from '@cindy/maker-core';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isAgentOneShotRouteDisabled } from '../maker-host/model-route-guard-live.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { agentSupportsOneShot, requestUtilityText } from '../utility-model/oneShotCandidates.js';
import {
  getEffectiveAuxiliaryModelChain,
  getEffectiveAuxiliaryModelChainSnapshot,
} from '../utility-model/resolveAuxiliaryModelChain.js';
import { MAKER_INVOKE } from './channels.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import type {
  HelpAnswerResult,
  HelpAskRequest,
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
  "zh-Hant-x-lzh": "Classical Chinese (文言) in Traditional characters, keeping UI names exactly as shown in the app",
  "zh-Hans-x-lzh": "Classical Chinese (文言) in Simplified characters, keeping UI names exactly as shown in the app",
};

type HelpOneShotTarget = {
  agentKind: AgentKind | null;
  options: OneShotOptions;
};

function isHelpOwnerScopeCurrent(scopeKey: string, chainSnapshot?: string): boolean {
  try {
    return !isAppSessionBoundaryPending()
      && activeOwnerScopeKey() === scopeKey
      && (chainSnapshot === undefined || getEffectiveAuxiliaryModelChainSnapshot() === chainSnapshot);
  } catch {
    return false;
  }
}

async function isHelpSessionAgentDispatchAllowed(
  target: HelpOneShotTarget,
  ownerScopeKey: string,
  auxiliaryChainSnapshot: string,
  resolvedModel?: string,
): Promise<boolean> {
  if (!target.agentKind) return false;
  if (!isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return false;
  if (await isAgentOneShotRouteDisabled(target.agentKind, target.options.model ?? resolvedModel)) return false;
  return isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot);
}

function normalizeLocale(locale: unknown): HelpLocale {
  return locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en' || locale === 'ja' || locale === 'ko' || locale === 'es' || locale === 'fr' || locale === 'de' || locale === 'pt-PT' || locale === 'pt-BR' || locale === 'zh-Hant-x-lzh' || locale === 'zh-Hans-x-lzh'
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

async function routeHelpTopics(
  maker: Maker,
  target: HelpOneShotTarget,
  history: HelpMessage[],
  ownerScopeKey: string,
): Promise<string[]> {
  if (HELP_KNOWLEDGE.length === 0) return [];
  try {
    const prompt = buildRouterPrompt(history);
    const auxiliaryChain = getEffectiveAuxiliaryModelChain();
    const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();
    const utility = await requestUtilityText(maker, prompt, {
      source: 'help',
      maxTokens: 30,
      timeoutMs: 12_000,
      beforeDispatch: async () => isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot),
    });
    if (!isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return [];
    let raw = utility.ok ? utility.text : '';
    const beforeSessionAgentDispatch = (route?: { model?: string }) =>
      isHelpSessionAgentDispatchAllowed(target, ownerScopeKey, auxiliaryChainSnapshot, route?.model);
    if (
      !raw &&
      auxiliaryChain.source === 'auto' &&
      target.agentKind &&
      await beforeSessionAgentDispatch()
    ) {
      raw = await maker.oneShot(target.agentKind, prompt, {
        source: 'help',
        ...target.options,
        maxTokens: 30,
        timeoutMs: 12_000,
        beforeDispatch: beforeSessionAgentDispatch,
      });
    }
    if (!isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return [];
    return parseRouterOutput(raw, KNOWN_DOC_IDS);
  } catch (err) {
    log.debug('help route failed', { error: String(err) });
    return [];
  }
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

async function getMostRecentSessionAgent(): Promise<AgentKind | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({ agentKind: sessions.agentKind })
      .from(sessions)
      .where(
        and(
          inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
          ne(sessions.status, 'deleted'),
        ),
      )
      .orderBy(desc(sessions.updatedAt))
      .limit(1);
    if (!row) return null;
    if (row.agentKind === 'cc' || row.agentKind === 'claude-code') return 'claude-code';
    if (row.agentKind === 'codex') return 'codex';
    if (row.agentKind === 'pi') return 'pi';
    return null;
  } catch (err) {
    log.debug('help recent-agent probe failed', { error: String(err) });
    return null;
  }
}

export async function pickHelpAgent(
  maker: Maker,
  preferredAgent: AgentKind | null,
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
  maker: Maker,
  preferredAgent: AgentKind | null,
): Promise<HelpOneShotTarget> {
  const agentKind = await pickHelpAgent(maker, preferredAgent);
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

export function registerMakerHelpIpc(maker: Maker): void {
  ipcMain.handle(
    MAKER_INVOKE.HELP_ASK,
    async (_event: Electron.IpcMainInvokeEvent, request: unknown): Promise<HelpAnswerResult> => {
      const req = (request ?? {}) as Partial<HelpAskRequest>;
      if (!isValidHistory(req.messages)) return { kind: 'no-answer' };
      const locale = normalizeLocale(req.locale);
      try {
        const ownerScopeKey = activeOwnerScopeKey();
        const preferredAgent = await getMostRecentSessionAgent();
        const target = await pickHelpOneShotTarget(maker, preferredAgent);
        const history = truncateHelpHistory(req.messages);
        const routedIds = await routeHelpTopics(maker, target, history, ownerScopeKey);
        const docs = HELP_KNOWLEDGE.filter((d) => routedIds.includes(d.id));
        const prompt = buildHelpPrompt(history, locale, target.agentKind, docs);
        const auxiliaryChain = getEffectiveAuxiliaryModelChain();
        const auxiliaryChainSnapshot = getEffectiveAuxiliaryModelChainSnapshot();
        const utility = await requestUtilityText(maker, prompt, {
          source: 'help',
          ...target.options,
          beforeDispatch: async () => isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot),
        });
        if (!isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return { kind: 'no-answer' };
        let raw = utility.ok ? utility.text : '';
        const beforeSessionAgentDispatch = (route?: { model?: string }) =>
          isHelpSessionAgentDispatchAllowed(target, ownerScopeKey, auxiliaryChainSnapshot, route?.model);
        if (
          !raw &&
          auxiliaryChain.source === 'auto' &&
          target.agentKind &&
          await beforeSessionAgentDispatch()
        ) {
          raw = await maker.oneShot(target.agentKind, prompt, {
            source: 'help',
            ...target.options,
            beforeDispatch: beforeSessionAgentDispatch,
          });
        }
        if (!isHelpOwnerScopeCurrent(ownerScopeKey, auxiliaryChainSnapshot)) return { kind: 'no-answer' };
        if (utility.ok) {
          log.debug('help ask used utility model', {
            provider: utility.providerId,
            model: utility.model,
            transport: utility.transport,
          });
        }
        return parseAssistantOutput(raw);
      } catch (err) {
        log.warn('help ask failed', { error: String(err) });
        return { kind: 'no-answer' };
      }
    },
  );
}
