import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import process from 'node:process';

const FORBIDDEN_TERMS = [
  {
    term: 'XDT' + 'Maker',
    replacement: 'Cindy',
  },
  {
    term: 'XDT' + ' Maker',
    replacement: 'Cindy',
  },
];

const FORBIDDEN_RELATIONSHIP_TERMS = [
  { term: '主' + '人', replacement: '直呼姓名或中性称谓（用户 / 本人 / 所属成员 / 绑定用户 / 拥有者）' },
  { term: '主' + '仆', replacement: '平等协作关系表述' },
  { term: '仆' + '人', replacement: '伙伴 / 助手' },
  { term: '主' + '僕', replacement: '平等協作關係表述' },
  { term: '僕' + '人', replacement: '夥伴 / 助手' },
  { term: 'ご主' + '人', replacement: 'ユーザー / 名前呼び' },
  { term: '主' + '様', replacement: 'ユーザー / 名前呼び' },
];

const RELATIONSHIP_RULE_DOCS = new Set([
  'AGENTS.md',
  'docs/product-rules/core-product-principles.md',
  'docs/design-rules/DESIGN.md',
  'docs/dev-rules/maker-core-and-agent-behavior.md',
  'i18n/glossary.json',
  'i18n/GLOSSARY.md',
]);

function isAllowedRelationshipRuleCitation(file, line, index) {
  if (
    index === 0 &&
    file === 'apps/desktop/resources/system-skills/_versions/2026-11-16-provider-sharing-shared-task-authority.md' &&
    line === '明确共享任务中的 Agent 沿任务原权限管理主' + '人的供应商分享成员，不新增访客工具权限门。'
  ) {
    return true;
  }
  if (!RELATIONSHIP_RULE_DOCS.has(file)) return false;
  if (file === 'i18n/glossary.json') {
    return /禁|forbidden|"[主ご주仆僕]/.test(line);
  }
  if (file === 'i18n/GLOSSARY.md') {
    return /禁|\|\s*\*\*User\*\*\s*\|/.test(line);
  }
  return /禁|不得/.test(line);
}

const ANY_LOCALE_JSON_RE = /^apps\/(?:desktop\/src\/renderer|mobile\/src)\/i18n\/locales\/[^/]+\/.+\.json$/;
const LOCALE_FORBIDDEN_RELATIONSHIP_RES = [
  {
    re: new RegExp('주' + '인'),
    label: '주' + '인',
    replacement: '사용자 / 소유자 / 이름 직접 호칭',
  },
  {
    re: new RegExp('之' + '主(?![题題机機力线線差言])'),
    label: '之' + '主',
    replacement: '所属成员 / 拥有者 / 发起人 / 君',
  },
];

const RUNTIME_PROMPT_SOURCE_RE = /^(?:(?:apps|packages)\/[^/]+\/src|apps\/desktop\/resources\/(?:system-skills|bot-packages)|deploy\/linux-desktop\/runtime-skills)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|md)$/;
const RUNTIME_PROMPT_EXCLUDED_RE = /(?:^|\/)(?:__tests__|vendor|i18n\/locales)\/|\.(?:test|spec)\.[^/]+$|documentPreviewAssets\.generated\.ts$/;
const INTERACTIVE_VIEW_TERM = /\bMCP(?:\s+Apps?\b|\s*应用)/i;
const INTERACTIVE_VIEW_REPLACEMENT = 'interactive view / plugin view（交互视图 / 插件交互视图）';
const INTERACTIVE_VIEW_DOC_RE = /^(?:(?:(?:apps|packages)\/[^/]+\/|packages\/plugin-protocol\/author\/)?README[^/]*\.md$|docs\/|apps\/desktop\/help-knowledge\/)/;
const INTERACTIVE_VIEW_SYSTEM_LOCALE_RE = /^apps\/mobile\/locales\/[^/]+\.json$/;
const INTERACTIVE_VIEW_SOURCE_RE = /^(?:(?:apps|packages)\/[^/]+\/src|apps\/desktop\/resources\/(?:system-skills|bot-packages)|deploy\/linux-desktop\/runtime-skills)\//;
const INTERACTIVE_VIEW_EXCLUDED_RE = /(?:^|\/)(?:__tests__|vendor)\/|\.(?:test|spec)\.[^/]+$/;
const INTERACTIVE_VIEW_HISTORY_RE = /^apps\/desktop\/resources\/system-skills\/_versions\/[^/]+\.md$/;
const INTERACTIVE_VIEW_RULE_DOCS = new Set(['AGENTS.md', 'docs/product-rules/plugin-views.md', 'i18n/GLOSSARY.md', 'i18n/glossary.json']);
const INTERACTIVE_VIEW_RULE_TERMS = String.raw`${INTERACTIVE_VIEW_TERM.source}(?:\s*(?:[/、]|或|\bor\b)\s*${INTERACTIVE_VIEW_TERM.source})*`;
const INTERACTIVE_VIEW_RULE_CITATION_RE = new RegExp(
  String.raw`(?:不得使用|禁用术语|禁止使用|forbidden terms?)\s*[：:]?\s*(?:「${INTERACTIVE_VIEW_RULE_TERMS}」|“${INTERACTIVE_VIEW_RULE_TERMS}”|"${INTERACTIVE_VIEW_RULE_TERMS}"|'${INTERACTIVE_VIEW_RULE_TERMS}'|${INTERACTIVE_VIEW_RULE_TERMS})`,
  'gi',
);

const PACKAGED_PARTNER_MANIFEST_RE = /^apps\/desktop\/resources\/bot-packages\/[^/]+\/[^/]+\/manifest\.json$/;
const RUNTIME_PROMPT_OWNER_RE = /\b(?:your|my)\s+(?:owner\b|master\b(?!\s+(?:keys?|branch(?:es)?)\b))/i;
const MODEL_TEXT_SOURCE_RE = new RegExp([
  '^packages/lizi-mcps/src/',
  '^packages/maker-core/src/memory/',
  '^packages/maker-shared/src/executionPolicy\\.ts$',
  '^apps/desktop/src/main/(?:mcp-integrations|input-handoff|session-share)/',
  '^apps/desktop/src/main/maker-host/(?:[^/]*prompt[^/]*|auto-permission-reviewer\\.ts)$',
  '^apps/desktop/src/main/maker-ipc/(?:botProjectTemplate|taskActionAuthorization)\\.ts$',
  '^apps/desktop/resources/(?:system-skills|bot-packages)/',
  '^deploy/linux-desktop/runtime-skills/',
].join('|'));
const UNQUALIFIED_OWNER_RE = /\bthe\s+owner\b(?!-)|^\W*owner\\?'s\b/i;
const UNQUALIFIED_OWNER_REPLACEMENT = 'the user, or the task owner when guests are involved';
const ENGLISH_RELATIONSHIP_RULE = {
  re: RUNTIME_PROMPT_OWNER_RE,
  replacement: 'the user / user (or person name directly)',
};
const LOCALE_RELATIONSHIP_RULES = [...LOCALE_FORBIDDEN_RELATIONSHIP_RES, ENGLISH_RELATIONSHIP_RULE];
const PARTNER_MANIFEST_RELATIONSHIP_RULES = [ENGLISH_RELATIONSHIP_RULE];

const FORBIDDEN_AGENT_TOOL_IDENTIFIERS = [
  { term: 'lizi_' + 'xdt_helper', replacement: 'cindy_helper' },
  { term: 'xdt_' + 'maker', replacement: 'cindy' },
];

function isAllowedLegacyAgentToolIdentifier(file, line, term) {
  if (term !== 'xdt_' + 'maker') return false;
  return (
    (file === 'packages/maker-core/src/agents/codex/index.ts' &&
      line.includes('LEGACY_ASK_USER_DYNAMIC_TOOL_NAMESPACE')) ||
    (file === 'packages/maker-core/src/agents/codex/index.test.ts' &&
      line.includes("namespace: '" + 'xdt_' + "maker'"))
  );
}

const ALLOWED_LEGACY_OCCURRENCES = new Set([
  [
    'apps/desktop/drizzle/0025_reclassify_codex_projectless_dialogues.sql',
    1,
    52,
    'XDT' + ' Maker',
  ].join(':'),
]);

const LOCALE_FILE_RE = /^apps\/desktop\/src\/renderer\/i18n\/locales\/[^/]+\/common\.json$/;
const LOCALE_BRAND_RE = /XDMaker|XD Maker|xdt-maker/;
const LOCALE_EXEMPT_KEY_PATHS = new Set([]);
function collectLocaleViolations(file, node, path, out) {
  if (typeof node === 'string') {
    if (!LOCALE_BRAND_RE.test(node)) return;
    if (LOCALE_EXEMPT_KEY_PATHS.has(path)) return;
    out.push({ file, key: path });
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      collectLocaleViolations(file, v, path ? `${path}.${k}` : k, out);
    }
  }
}

function fail(message) {
  console.error(`[brand-terminology-guard] ${message}`);
  process.exit(1);
}

const listed = spawnSync('git', ['ls-files', '-z'], {
  encoding: 'buffer',
  maxBuffer: 64 * 1024 * 1024,
});

if (listed.error || listed.status !== 0) {
  fail(`git ls-files failed with exit ${listed.status ?? 'null'}\n${listed.error ? `${listed.error.code ?? 'spawn error'}: ${listed.error.message}` : ''}\n${listed.stderr?.toString('utf8') ?? ''}`);
}

const files = listed.stdout
  .toString('utf8')
  .split('\0')
  .filter(Boolean);

const violations = [];
const agentToolIdentifierViolations = [];
const localeViolations = [];
const relationshipViolations = [];
const interactiveViewViolations = [];

function collectJsonTerminologyViolations(file, node, path, rules, out) {
  if (typeof node === 'string') {
    for (const rule of rules) {
      const match = node.match(rule.re);
      if (match) {
        out.push({ file, location: `key "${path}"`, term: rule.label ?? match[0], replacement: rule.replacement });
      }
    }
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      collectJsonTerminologyViolations(file, v, path ? `${path}.${k}` : k, rules, out);
    }
  }
}

for (const file of files) {
  let buffer;
  try {
    buffer = readFileSync(file);
  } catch {
    continue;
  }
  if (buffer.includes(0)) continue;

  const text = buffer.toString('utf8');

  const isBrandLocale = LOCALE_FILE_RE.test(file);
  const isLocale = ANY_LOCALE_JSON_RE.test(file);
  const isPartnerManifest = PACKAGED_PARTNER_MANIFEST_RE.test(file);
  const isInteractiveViewJson = isLocale || isPartnerManifest || INTERACTIVE_VIEW_SYSTEM_LOCALE_RE.test(file);
  if (isBrandLocale || isInteractiveViewJson) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail(`${file} is not valid JSON`);
    }
    if (isInteractiveViewJson) {
      collectJsonTerminologyViolations(file, parsed, '', [
        { re: INTERACTIVE_VIEW_TERM, replacement: INTERACTIVE_VIEW_REPLACEMENT },
      ], interactiveViewViolations);
    }
    if (isBrandLocale) {
      collectLocaleViolations(file, parsed, '', localeViolations);
    }
    if (isLocale || isPartnerManifest) {
      const rules = isLocale ? LOCALE_RELATIONSHIP_RULES : PARTNER_MANIFEST_RELATIONSHIP_RULES;
      collectJsonTerminologyViolations(file, parsed, '', rules, relationshipViolations);
    }
  }
  const isRuleDoc = INTERACTIVE_VIEW_RULE_DOCS.has(file);
  if (!isInteractiveViewJson && (isRuleDoc || INTERACTIVE_VIEW_DOC_RE.test(file) ||
      (INTERACTIVE_VIEW_SOURCE_RE.test(file) && !INTERACTIVE_VIEW_EXCLUDED_RE.test(file) &&
        !INTERACTIVE_VIEW_HISTORY_RE.test(file)))) {
    for (const match of text.matchAll(new RegExp(INTERACTIVE_VIEW_TERM, 'gi'))) {
      const offset = match.index;
      const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
      const lineEnd = text.indexOf('\n', offset);
      const line = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      const column = offset - lineStart;
      if (isRuleDoc && Array.from(line.matchAll(INTERACTIVE_VIEW_RULE_CITATION_RE)).some(citation =>
        citation.index <= column && column + match[0].length <= citation.index + citation[0].length,
      )) continue;
      interactiveViewViolations.push({
        file,
        location: String(text.slice(0, offset).split('\n').length),
        term: match[0],
        replacement: INTERACTIVE_VIEW_REPLACEMENT,
      });
    }
  }
  const checkRuntimePrompt = RUNTIME_PROMPT_SOURCE_RE.test(file) && !RUNTIME_PROMPT_EXCLUDED_RE.test(file);
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!file.startsWith('.cindy/project-knowledge/')) {
      for (const { term, replacement } of FORBIDDEN_AGENT_TOOL_IDENTIFIERS) {
        if (!line.includes(term)) continue;
        if (isAllowedLegacyAgentToolIdentifier(file, line, term)) continue;
        agentToolIdentifierViolations.push({
          file,
          line: index + 1,
          term,
          replacement,
        });
      }
      if (
        file.startsWith('packages/lizi-mcps/src/') &&
        (/category\s*:\s*['"]xdt['"]/.test(line) || line.includes('category=xdt'))
      ) {
        agentToolIdentifierViolations.push({
          file,
          line: index + 1,
          term: 'xdt helper category',
          replacement: 'cindy helper category',
        });
      }
      for (const { term, replacement } of FORBIDDEN_RELATIONSHIP_TERMS) {
        if (!line.includes(term)) continue;
        if (isAllowedRelationshipRuleCitation(file, line, index)) continue;
        relationshipViolations.push({
          file,
          location: `${index + 1}`,
          term,
          replacement,
        });
      }
      if (checkRuntimePrompt) {
        const trimmed = line.trim();
        const isPureComment = !file.endsWith('.md') &&
          (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'));
        if (!isPureComment) {
          const match = line.match(RUNTIME_PROMPT_OWNER_RE);
          if (match) {
            relationshipViolations.push({
              file,
              location: `${index + 1}`,
              term: match[0],
              replacement: ENGLISH_RELATIONSHIP_RULE.replacement,
            });
          }
          const unqualified = MODEL_TEXT_SOURCE_RE.test(file) && line.match(UNQUALIFIED_OWNER_RE);
          if (unqualified) {
            relationshipViolations.push({
              file,
              location: `${index + 1}`,
              term: unqualified[0].trim(),
              replacement: UNQUALIFIED_OWNER_REPLACEMENT,
            });
          }
        }
      }
    }
    for (const { term, replacement } of FORBIDDEN_TERMS) {
      let searchFrom = 0;
      while (searchFrom < line.length) {
        const column = line.indexOf(term, searchFrom);
        if (column === -1) break;
        const lineNumber = index + 1;
        const columnNumber = column + 1;
        const legacyKey = [file, lineNumber, columnNumber, term].join(':');
        searchFrom = column + term.length;
        if (ALLOWED_LEGACY_OCCURRENCES.has(legacyKey)) continue;
        violations.push({
          file,
          line: lineNumber,
          column: columnNumber,
          term,
          replacement,
        });
      }
    }
  }
}

if (interactiveViewViolations.length > 0) {
  console.error('❌ [brand-terminology-guard] deprecated interactive view terminology found');
  for (const hit of interactiveViewViolations) {
    console.error(`  ${hit.file}:${hit.location} uses "${hit.term}" → use ${hit.replacement}`);
  }
  process.exit(1);
}

if (relationshipViolations.length > 0) {
  console.error('❌ [brand-terminology-guard] forbidden master-servant relationship terms found');
  for (const hit of relationshipViolations) {
    console.error(`  ${hit.file}:${hit.location} uses "${hit.term}" → use ${hit.replacement}`);
  }
  console.error('\nCindy 禁止以不对等称谓表达人与产品、伙伴或设备的关系：面向人应直呼姓名或使用中性称谓，提示词中用户输入始终是 user / 用户。');
  process.exit(1);
}

if (agentToolIdentifierViolations.length > 0) {
  console.error('❌ [brand-terminology-guard] deprecated agent tool identifiers found');
  for (const hit of agentToolIdentifierViolations) {
    console.error(`  ${hit.file}:${hit.line} uses "${hit.term}" → use "${hit.replacement}"`);
  }
  console.error('\nOnly the explicit Codex resume compatibility path may retain the legacy namespace.');
  process.exit(1);
}

if (violations.length > 0) {
  console.error('❌ [brand-terminology-guard] forbidden product spellings found');
  for (const hit of violations) {
    console.error(`  ${hit.file}:${hit.line}:${hit.column} uses "${hit.term}" → use "${hit.replacement}"`);
  }
  console.error('\nAllowed technical identifiers such as xdt-maker://, @xdt-maker, and xdt-maker-* are not checked by this guard.');
  console.error('Known immutable historical migration strings are allowlisted by exact file/line/column.');
  process.exit(1);
}

if (localeViolations.length > 0) {
  console.error('❌ [brand-terminology-guard] hardcoded brand name in locale files — use {{appName}}');
  for (const hit of localeViolations) {
    console.error(`  ${hit.file} → key "${hit.key}"`);
  }
  console.error('\nlocale 文案里的品牌名必须写 {{appName}}(由 i18next defaultVariables 注入 BRAND_NAME)。');
  console.error('标识符例外属于稳定标识符层，不要将其当作 locale 展示文案改名。');
  process.exit(1);
}

console.log('✅ [brand-terminology-guard] PASS — no forbidden brand spellings, locales use {{appName}}');
