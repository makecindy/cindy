import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ELLIPSIS_LOCALES,
  HALFWIDTH_PUNCT_LOCALES,
  FULL_WIDTH_PUNCT,
  auditEnglishCopy,
  findCaseMismatch,
  findEnglishCopyIssues,
  findHalfWidthPunct,
  hasAsciiEllipsis,
  makeEnglishCopyExemptChecker,
  makeExemptChecker,
  textDigest,
  occursIn,
  stripNonProse,
  normalizeForPunctuation,
  countOccurrences,
  countHalfWidthPunct,
  countCaseMismatches,
  caseStandardFor,
  sourceMentions,
  makeSourceTermMatcher,
  countStraightProseQuotes,
} from '../shared/glossary-rules.mjs';
import { validateAgainstSchema } from '../shared/json-schema-lite.mjs';
import { normalizeDocEol, renderGlossaryDoc } from '../shared/glossary-doc.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function setupSameSourceReport(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-same-source-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scriptDir = path.join(root, 'scripts');
  const script = path.join(scriptDir, 'check-same-source.mjs');
  fs.mkdirSync(scriptDir);
  fs.copyFileSync(new URL('../check-same-source.mjs', import.meta.url), script);
  return { root, script };
}

function writeSameSourceCatalog(root, locale, filename, catalog) {
  const dir = path.join(root, 'apps/desktop/src/renderer/i18n/locales', locale);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), JSON.stringify(catalog));
}

test('check:same-source: the report detects nested cloud copy without replacing common copy', (context) => {
  const { root, script } = setupSameSourceReport(context);

  for (const [locale, common, cloud] of [
    ['zh-CN', '设置', '设置'],
    ['en', 'Settings', 'Settings'],
    ['id', 'Setelan', 'Pengaturan'],
  ]) {
    writeSameSourceCatalog(root, locale, 'common.json', {
      settings: { title: common, section: { title: common } },
    });
    writeSameSourceCatalog(root, locale, 'cloud.json', {
      settings: { section: { title: 'shadowed', cloudTitle: cloud } },
    });
  }

  const report = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /组数：1/);
  assert.match(report.stdout, /"Setelan"\s+@ desktop:settings\.title \(\+1\)/);
  assert.match(report.stdout, /"Pengaturan"\s+@ desktop:settings\.section\.cloudTitle/);

  const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stderr, /--strict：存在同源多译/);
});

for (const { form, first, second } of [
  { form: 'one', first: '{{count}} computadora', second: '{{count}} ordenador' },
  { form: 'many', first: '{{count}} de computadoras', second: '{{count}} de ordenadores' },
]) {
  test('check:same-source: the report includes target plural form ' + form + ' missing from a reference', (context) => {
    const { root, script } = setupSameSourceReport(context);
    for (const [locale, singular, other] of [
      ['zh-CN', undefined, '{{count}} 台电脑'],
      ['en', '{{count}} computer', '{{count}} computers'],
      ['es', '{{count}} equipo', '{{count}} equipos'],
    ]) {
      const common = { count_other: other };
      if (singular !== undefined) common.count_one = singular;
      const catalog = {
        settings: { ...common, ...(locale === 'es' && { ['count_' + form]: first }) },
        models: { ...common, ...(locale === 'es' && { ['count_' + form]: second }) },
      };
      writeSameSourceCatalog(root, locale, 'common.json', catalog);
    }

    const report = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /组数：1/);
    assert.ok(report.stdout.includes(JSON.stringify(first) + '  @ desktop:settings.count_' + form));
    assert.ok(report.stdout.includes(JSON.stringify(second) + '  @ desktop:models.count_' + form));

    const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
    assert.equal(strict.status, 1, strict.stderr);
  });
}

test('check:same-source: distinct plural forms with identical source text do not conflict', (context) => {
  const { root, script } = setupSameSourceReport(context);
  writeSameSourceCatalog(root, 'zh-CN', 'common.json', { count_other: '{{count}} 条消息' });
  writeSameSourceCatalog(root, 'en', 'common.json', { count_one: '{{count}}', count_other: '{{count}}' });
  writeSameSourceCatalog(root, 'es', 'common.json', {
    count_one: '{{count}} mensaje',
    count_other: '{{count}} mensajes',
  });

  const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 0, strict.stderr);
  assert.match(strict.stdout, /组数：0/);
});

test('occursIn: 连字符复合词不算命中(ssh-agent ≠ 产品 Agent)', () => {
  assert.equal(occursIn('密钥已加载到 ssh-agent', 'agent'), false);
  assert.equal(occursIn('检查 user-agent 头', 'agent'), false);
  assert.equal(occursIn('字段 agent_id 缺失', 'agent'), false);
  assert.equal(occursIn('展开 agent 设置', 'agent'), true);
});

test('occursIn: 允许复数但不误伤更长的标识符', () => {
  assert.equal(occursIn('更多 Plugin 操作', 'Plugin'), true);
  assert.equal(occursIn('已安装 Plugins', 'Plugin'), true);
  assert.equal(occursIn('PluginRegistry 初始化', 'Plugin'), false);
});

test('occursIn: 中文术语按子串匹配(无词边界概念)', () => {
  assert.equal(occursIn('这是代理设置', '代理'), true);
  assert.equal(occursIn('这是插件设置', '代理'), false);
});

test('occursIn: 大小写敏感 —— forbidden 区分 Plugin 与 plugin', () => {
  assert.equal(occursIn('更多 plugin 操作', 'Plugin'), false);
});

test('stripNonProse: 剥离 i18next 插值,避免变量名与术语同形误报', () => {
  assert.equal(occursIn(stripNonProse('在 {{project}} 中新建'), 'project'), false);
  assert.equal(occursIn(stripNonProse('该 Project 下的会话'), 'Project'), true);
});

test('stripNonProse: 剥离 URL、邮箱与文件名', () => {
  assert.equal(occursIn(stripNonProse('打开 https://x.com/agent/list'), 'agent'), false);
  assert.equal(occursIn(stripNonProse('读取 project.json 失败'), 'project'), false);
  assert.equal(occursIn(stripNonProse('联系 agent@example.com'), 'agent'), false);
});

test('stripNonProse: 剥离 Trans 占位、$t 引用与独立斜杠命令', () => {
  assert.equal(stripNonProse('前<0>中</0>后').includes('<0>'), false);
  assert.equal(stripNonProse('$t(common.agent) 之后').includes('$t('), false);
  assert.equal(occursIn(stripNonProse('Commandes : /new, /session, /help'), 'session'), false);
  assert.equal(occursIn(stripNonProse('Agent/Worker 协作'), 'Worker'), true);
  assert.equal(occursIn(stripNonProse('Voir /usr/session/log'), 'session'), true);
});

test('findCaseMismatch: 命中错误形态时返回实际拼写,正确时返回 null', () => {
  assert.equal(findCaseMismatch('归档 worker', 'Worker'), 'worker');
  assert.equal(findCaseMismatch('归档 Worker', 'Worker'), null);
  assert.equal(findCaseMismatch('归档 WORKER', 'Worker'), 'WORKER');
});

test('findCaseMismatch: 复数形态归一后再比对,不误报 Workers', () => {
  assert.equal(findCaseMismatch('所有 Workers 已停止', 'Worker'), null);
  assert.equal(findCaseMismatch('所有 workers 已停止', 'Worker'), 'worker');
});

test('findCaseMismatch: 连字符复合词同样豁免', () => {
  assert.equal(findCaseMismatch('service-worker 已注册', 'Worker'), null);
});

test('findCaseMismatch: 扫描全部匹配,不因首个正确就漏掉后面的错误形态', () => {
  assert.equal(findCaseMismatch('创建 Worker 后，该 worker 会自动启动', 'Worker'), 'worker');
  assert.equal(findCaseMismatch('Agent 与另一个 agent 协作', 'Agent'), 'agent');
  assert.equal(findCaseMismatch('创建 Worker 后，该 Worker 会自动启动', 'Worker'), null);
});

test('makeExemptChecker: 完整路径精确匹配', () => {
  const isExempt = makeExemptChecker(['desktop:settings.a.b']);
  assert.equal(isExempt('desktop:settings.a.b'), true);
  assert.equal(isExempt('desktop:settings.a.c'), false);
});

test('makeExemptChecker: 以点结尾的子树前缀豁免整段', () => {
  const isExempt = makeExemptChecker(['desktop:settings.remote.']);
  assert.equal(isExempt('desktop:settings.remote.keys.inAgent'), true);
  assert.equal(isExempt('desktop:settings.remoteControl.hook'), false, '前缀必须含点,不能误伤 remoteControl');
});

test('makeExemptChecker: 不支持按末段 key 名匹配', () => {
  const isExempt = makeExemptChecker(['title']);
  assert.equal(isExempt('desktop:settings.a.title'), false);
});

test('makeExemptChecker: 空/缺省列表不豁免任何 key', () => {
  assert.equal(makeExemptChecker(undefined)('desktop:any.key'), false);
  assert.equal(makeExemptChecker([])('desktop:any.key'), false);
});

test('findHalfWidthPunct: 只在汉字后触发', () => {
  assert.equal(findHalfWidthPunct('保存失败:原因'), ':');
  assert.equal(findHalfWidthPunct('授权失败,请重试'), ',');
  assert.equal(findHalfWidthPunct('保存失败：原因'), null);
  assert.equal(findHalfWidthPunct('Error: not found'), null);
  assert.equal(findHalfWidthPunct('共 1,000 项'), null);
});

test('findHalfWidthPunct: 覆盖分号与问号叹号', () => {
  assert.equal(findHalfWidthPunct('加载失败;请重试'), ';');
  assert.equal(findHalfWidthPunct('确定要删除吗?'), '?');
  assert.equal(findHalfWidthPunct('操作成功!'), '!');
  assert.equal(findHalfWidthPunct('加载失败；请重试'), null);
  assert.equal(findHalfWidthPunct('确定要删除吗？'), null);
});

test('FULL_WIDTH_PUNCT: 覆盖全部受检半角标点', () => {
  for (const mark of [',', ':', ';', '!', '?']) {
    assert.ok(FULL_WIDTH_PUNCT[mark], `缺少 ${mark} 的全角映射`);
    assert.equal(findHalfWidthPunct(`中文${mark}`), mark);
    assert.equal(findHalfWidthPunct(`中文${FULL_WIDTH_PUNCT[mark]}`), null);
  }
});

test('标点规则的 locale 适用范围有数据依据', () => {
  assert.equal(HALFWIDTH_PUNCT_LOCALES.has('zh-CN'), true);
  assert.equal(HALFWIDTH_PUNCT_LOCALES.has('zh-TW'), true);
  assert.equal(HALFWIDTH_PUNCT_LOCALES.has('ja'), false);
  assert.equal(HALFWIDTH_PUNCT_LOCALES.has('ko'), false);
  for (const locale of ['zh-CN', 'zh-TW', 'ja', 'ko']) {
    assert.equal(ELLIPSIS_LOCALES.has(locale), true, `${locale} 应纳入省略号规则`);
  }
});

test('hasAsciiEllipsis: 识别三点省略号', () => {
  assert.equal(hasAsciiEllipsis('加载中...'), true);
  assert.equal(hasAsciiEllipsis('加载中…'), false);
});

test('findEnglishCopyIssues: 命中正文违规,不误伤插值、近形词与带宾语的按钮', () => {
  const rules = (text) => findEnglishCopyIssues(text).map((issue) => issue.rule);
  assert.deepEqual(rules('Operation failed. Please try again later.'), ['en-please']);
  assert.deepEqual(rules('Pushed successfully'), ['en-successfully']);
  assert.deepEqual(rules('Installed "{{name}}"'), ['en-straight-quote']);
  assert.deepEqual(rules('OK'), ['en-bare-action']);
  assert.deepEqual(rules('{{please}} pleased https://x.test/?q="a" Installed “{{name}}”'), []);
  assert.deepEqual(rules('Submit issue'), []);
});

test('makeEnglishCopyExemptChecker: 只豁免登记的规则与精确 key', () => {
  const key = 'desktop:settings.ghosts.market.sources.guide.manifestBody';
  const isExempt = makeEnglishCopyExemptChecker({ 'en-straight-quote': [key] });
  assert.equal(isExempt('en-straight-quote', key), true);
  assert.equal(isExempt('en-please', key), false);
  assert.equal(isExempt('en-straight-quote', `${key}Extra`), false);
  assert.throws(() => makeEnglishCopyExemptChecker({ 'en-straight-quote': ['desktop:settings.'] }), /精确 key/);
  assert.throws(() => makeEnglishCopyExemptChecker({ 'en-straight-qoute': [key] }), /规则名未知/);
});

test('auditEnglishCopy: 冻结按次数与摘要,已冻结文案再加同类违规也报新增', () => {
  const key = 'mobile/loginMessages:invalidEmail';
  const frozen = 'Please enter a valid email address';
  const known = [`${key}\ten-please\tplease×1\t${textDigest(frozen)}`];

  assert.deepEqual(auditEnglishCopy([{ key, value: frozen }], { known }), { added: [], stale: [] });

  const grown = auditEnglishCopy([{ key, value: `${frozen}. Please check your account.` }], { known });
  assert.deepEqual(grown.added.map((line) => line.split(': ')[1].split('—')[0]), ['en-please(please×2)']);
  assert.deepEqual(grown.stale, known);

  const exempted = auditEnglishCopy(
    [
      { key: 'desktop:b', value: 'Use {"source": "local"}' },
      { key: 'desktop:c', value: 'Pushed successfully' },
    ],
    { isExempt: makeEnglishCopyExemptChecker({ 'en-straight-quote': ['desktop:b'] }) },
  );
  assert.deepEqual(exempted.added.map((line) => line.split(': ')[0]), ['desktop:c']);
});

const glossary = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n', 'glossary.json'), 'utf8'));

test('Desktop billing: 金额和余额文案不得恢复 Credits / 点数', () => {
  const credits = glossary.terms.find((term) => term.id === 'credits');
  assert.ok(credits);
  const creditMatcher = makeSourceTermMatcher('Credit');
  const violations = [];
  for (const locale of glossary.locales) {
    const file = path.join(
      ROOT,
      'apps',
      'desktop',
      'src',
      'renderer',
      'i18n',
      'locales',
      locale,
      'common.json',
    );
    const { billing } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(
      billing && typeof billing === 'object',
      `${locale}: 缺少 billing 文案`,
    );
    const scan = (obj, prefix) => {
      for (const [key, value] of Object.entries(obj)) {
        const keyPath = `${prefix}.${key}`;
        if (value && typeof value === 'object') {
          scan(value, keyPath);
        } else if (typeof value === 'string') {
          const prose = stripNonProse(value).replace(/\bcredit cards?\b/gi, '');
          const translated = credits.translations[locale];
          if (
            creditMatcher.test(prose) ||
            (translated && occursIn(prose, translated))
          ) {
            violations.push(`${locale}:${keyPath}: ${value}`);
          }
        }
      }
    };
    scan(billing, 'billing');
  }
  assert.deepEqual(
    violations,
    [],
    'Cindy 计费文案须使用金额/余额，详见 glossary 的 credits 条目',
  );
});

test('glossary.json: id 唯一且格式合法', () => {
  const ids = glossary.terms.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, '术语 id 必须唯一——baseline 用它做锚点');
  for (const id of ids) {
    assert.match(id, /^[a-z0-9-]+$/, `id "${id}" 必须是 kebab-case`);
  }
});

test('glossary.json: 每条术语都有裁决理由', () => {
  for (const term of glossary.terms) {
    assert.ok(term.note?.trim(), `术语 ${term.id} 缺 note——没有理由的裁决会被后人反复推翻`);
  }
});

test('glossary.json: decided 术语必须给出所有非源语言的译法', () => {
  const targets = glossary.locales.filter((l) => l !== glossary.sourceLocale);
  for (const term of glossary.terms.filter((t) => t.status === 'decided')) {
    for (const locale of targets) {
      assert.ok(
        term.translations?.[locale]?.trim(),
        `已裁决术语 ${term.id} 缺 ${locale} 译法;拿不准应留在 status=proposed`,
      );
    }
  }
});

test('glossary.json: forbidden 不能与自己的标准译法冲突', () => {
  for (const term of glossary.terms) {
    for (const [locale, words] of Object.entries(term.forbidden ?? {})) {
      const standard = term.translations?.[locale];
      if (!standard) continue;
      const texts = words.map((w) => (typeof w === 'string' ? w : w.text));
      assert.ok(
        !texts.includes(standard),
        `术语 ${term.id} 在 ${locale} 把标准译法「${standard}」同时列为禁用,规则自相矛盾`,
      );
    }
  }
});

test('glossary.json: 声明的译法必须是现状主流，否则要写明为何有意偏离', () => {
  const MIN_RATIO = 0.35;
  const load = (locale) => {
    const out = new Map();
    const flatten = (obj, prefix) => {
      for (const [k, v] of Object.entries(obj)) {
        const kp = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, kp);
        else if (typeof v === 'string') out.set(kp, v);
      }
    };
    flatten(
      JSON.parse(fs.readFileSync(path.join(ROOT, `apps/desktop/src/renderer/i18n/locales/${locale}/common.json`), 'utf8')),
      '',
    );
    return out;
  };

  const corpus = Object.fromEntries(glossary.locales.map((l) => [l, load(l)]));
  const problems = [];

  for (const term of glossary.terms) {
    if (term.status !== 'decided') continue;
    const escaped = term.en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escaped}s?(?![A-Za-z0-9_-])`, 'i');
    const keys = [...corpus[glossary.sourceLocale]].filter(([, v]) => re.test(v)).map(([k]) => k);
    if (keys.length < 8) continue;

    for (const locale of glossary.locales) {
      if (locale === glossary.sourceLocale) continue;
      const declared = term.translations?.[locale];
      if (!declared) continue;
      const accepted = [declared, ...(term.alsoAllowed?.[locale] ?? []).map((v) => v.text)];
      const hit = keys.filter((k) => {
        const value = corpus[locale].get(k);
        return value && accepted.some((a) => value.includes(a));
      }).length;
      const ratio = hit / keys.length;
      if (ratio >= MIN_RATIO) continue;
      if (term.minorityByDesign?.[locale]?.trim()) continue;
      problems.push(
        `${term.id}/${locale}: 声明「${declared}」只覆盖 ${hit}/${keys.length} ` +
          `(${Math.round(ratio * 100)}%)，既非主流又没写 minorityByDesign 理由`,
      );
    }
  }

  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
});

test('glossary.json: 同一 locale 下 forbidden 词不跨术语重复', () => {
  const owner = new Map();
  for (const term of glossary.terms) {
    for (const [locale, words] of Object.entries(term.forbidden ?? {})) {
      for (const entry of words) {
        const word = typeof entry === 'string' ? entry : entry.text;
        const scope = typeof entry === 'string' ? '' : `@${entry.whenEn}`;
        const slot = `${locale}\t${word}${scope}`;
        const prev = owner.get(slot);
        assert.equal(
          prev,
          undefined,
          `${locale} 的禁用词「${word}」同时登记在 ${prev} 与 ${term.id} 下,会造成重复报告`,
        );
        owner.set(slot, term.id);
      }
    }
  }
});

test('glossary.json: exempt 路径带来源前缀,不是裸 key', () => {
  for (const term of glossary.terms) {
    for (const item of term.exempt ?? []) {
      assert.match(
        item,
        /^(desktop(?:\/[a-zA-Z]+)?|mobile\/[a-zA-Z]+):.+$/,
        `术语 ${term.id} 的豁免 "${item}" 缺来源前缀(desktop: / desktop/<ns>: / mobile/<ns>:)`,
      );
    }
  }
});

test('glossary.json: locales 与 desktop SUPPORTED_LOCALES 一致', () => {
  const localeTs = fs.readFileSync(path.join(ROOT, 'apps/desktop/src/shared/locale.ts'), 'utf8');
  const match = localeTs.match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/);
  assert.ok(match, '无法从 locale.ts 解析 SUPPORTED_LOCALES');
  const supported = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(
    [...glossary.locales].sort(),
    [...supported].sort(),
    '术语表覆盖的语言必须与 SUPPORTED_LOCALES 一致,新增语言时两处一起改',
  );
});

test('GLOSSARY.md 与 glossary.json 同步', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'i18n', 'GLOSSARY.md'), 'utf8');
  assert.equal(
    normalizeDocEol(doc),
    normalizeDocEol(renderGlossaryDoc(glossary)),
    'i18n/GLOSSARY.md 已过期,运行 pnpm i18n:glossary-doc 重新生成',
  );
});

test('GLOSSARY.md 同步校验对 CRLF 检出不误报', () => {
  const rendered = renderGlossaryDoc(glossary);
  const asCrlf = rendered.replace(/\n/g, '\r\n');
  assert.notEqual(asCrlf, rendered, '前置条件:CRLF 版本应与 LF 版本逐字符不同');
  assert.equal(
    normalizeDocEol(asCrlf),
    normalizeDocEol(rendered),
    'CRLF 检出必须被判为同步——比较前要归一化行尾',
  );
});

test('glossary-baseline.json: 条目格式合法且无重复', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n', 'glossary-baseline.json'), 'utf8'));
  const entries = baseline.entries ?? [];
  assert.equal(new Set(entries).size, entries.length, 'baseline 不应有重复条目');
  for (const entry of entries) {
    const parts = entry.split('\t');
    assert.equal(
      parts.length,
      5,
      `baseline 条目 "${entry}" 应为 locale\\tkey\\trule\\tdetail\\tdigest 五段`,
    );
    assert.ok(glossary.locales.includes(parts[0]), `baseline 条目语言 "${parts[0]}" 不在术语表 locales 内`);
    assert.match(parts[4], /^[0-9a-f]{12}$/, `baseline 条目摘要格式不对: ${parts[4]}`);
  }
});

test('validateAgainstSchema: 正本必须符合自己的 schema', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n', 'glossary.schema.json'), 'utf8'));
  assert.deepEqual(validateAgainstSchema(glossary, schema), []);
});

test('validateAgainstSchema: 拼错的字段名被判为未知字段', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { forbidden: { type: 'array', items: { type: 'string' } } },
  };
  const errors = validateAgainstSchema({ forbiden: ['会话'] }, schema);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /forbiden/);
});

test('validateAgainstSchema: 校验 required / enum / pattern / oneOf', () => {
  const schema = {
    type: 'object',
    required: ['id', 'status'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', pattern: '^[a-z0-9-]+$' },
      status: { enum: ['decided', 'proposed'] },
      forbidden: {
        type: 'array',
        items: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              required: ['text', 'whenEn'],
              additionalProperties: false,
              properties: { text: { type: 'string' }, whenEn: { type: 'string' } },
            },
          ],
        },
      },
    },
  };
  assert.deepEqual(validateAgainstSchema({ id: 'session', status: 'decided' }, schema), []);
  assert.match(validateAgainstSchema({ id: 'session' }, schema).join(), /缺少必填字段 "status"/);
  assert.match(
    validateAgainstSchema({}, { type: 'object', required: ['toString'] }).join(),
    /缺少必填字段 "toString"/,
  );
  assert.match(validateAgainstSchema({ id: 'Session', status: 'decided' }, schema).join(), /不匹配/);
  assert.match(validateAgainstSchema({ id: 'a', status: 'decied' }, schema).join(), /取值必须是/);
  assert.match(
    validateAgainstSchema({ id: 'a', status: 'decided', forbidden: [{ text: '代理' }] }, schema).join(),
    /oneOf/,
  );
});

test('validateAgainstSchema: schema 用了未实现的关键字必须报错而非忽略', () => {
  assert.throws(
    () => validateAgainstSchema({}, { type: 'object', anyOf: [{ type: 'object' }] }),
    /未实现的关键字 "anyOf"/,
  );
});

test('normalizeForPunctuation: 插值后的半角标点能被检出', () => {
  const raw = '已缓存 {{total}},上限 {{limit}};清掉后会重新拉取。';
  assert.equal(findHalfWidthPunct(stripNonProse(raw)), null, '这正是原先漏检的成因');
  assert.equal(findHalfWidthPunct(normalizeForPunctuation(raw)), ',');
});

test('normalizeForPunctuation: 两个插值之间的标点是格式分隔符,不判违规', () => {
  for (const raw of ['二维码将在 {{minutes}}:{{seconds}} 后过期', '{{label}}: {{path}}']) {
    assert.equal(findHalfWidthPunct(normalizeForPunctuation(raw)), null, raw);
  }
});

test('normalizeForPunctuation: 文件名与 URL 里的冒号不算标点违规', () => {
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('请检查 config.json:12 行')), null);
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('详见 https://a.example/b:8080 页面')), null);
});

test('glossary.schema.json: terms 不能为空——空表会让整套门禁静默消失', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n', 'glossary.schema.json'), 'utf8'));
  const errors = validateAgainstSchema({ ...glossary, terms: [] }, schema);
  assert.ok(
    errors.some((e) => /terms.*至少需要 1 项|至少需要 1 项/.test(e)),
    `空 terms 必须被拒绝,实际错误:${JSON.stringify(errors)}`,
  );
});

test('stripNonProse: URL 后紧跟中文时,不能把后面的正文一起吞掉', () => {
  const stripped = stripNonProse('请访问 https://x.test，返回对话列表继续操作');
  assert.ok(stripped.includes('返回对话列表继续操作'), `URL 之后的正文被吞了:${JSON.stringify(stripped)}`);
  assert.ok(!stripped.includes('x.test'));
});

test('glossary.json: 语言键必须都在 locales 里', () => {
  const locales = new Set(glossary.locales);
  for (const term of glossary.terms) {
    for (const field of ['translations', 'forbidden', 'alsoAllowed', 'minorityByDesign']) {
      for (const locale of Object.keys(term[field] ?? {})) {
        assert.ok(locales.has(locale), `术语 ${term.id} 的 ${field}.${locale} 语言键不在 locales 里`);
      }
    }
  }
});

test('stripNonProse: 任意扩展名的文件名都要剥离,但不能吃掉数字', () => {
  for (const [text, gone] of [
    ['请编辑 plugin.py 后重试', 'plugin'],
    ['运行 worker.go', 'worker'],
    ['打开 Agent.java', 'Agent'],
  ]) {
    assert.ok(!stripNonProse(text).includes(gone), text);
  }
  assert.ok(stripNonProse('已用 1.5 GB').includes('1.5'));
  assert.ok(stripNonProse('版本 v1.0 可用').includes('v1.0'));
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('已用 1.5 GB，缓存超限,请清理')), ',');
});

test('findHalfWidthPunct: 右括号等闭合符号也算中文正文的左边界', () => {
  assert.equal(findHalfWidthPunct('可润色改写正文(直接替换),或用卡片替换'), ',');
  assert.equal(findHalfWidthPunct('卸载「{{name}}」?'.replace('{{name}}', 'x')), '?');
  assert.equal(findHalfWidthPunct('see (note), then continue'), ',');
});

test('禁用译法的提示不给替换目标,只给英文源', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'check-i18n-glossary.mjs'), 'utf8');
  const forbiddenBlock = src
    .slice(src.indexOf("rule: 'forbidden-term'"), src.indexOf("rule: 'term-case'"))
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  assert.ok(forbiddenBlock.includes('hint:'), '未定位到 forbidden-term 的提示构造');
  assert.ok(
    !forbiddenBlock.includes('应为'),
    'forbidden-term 的提示不应给出替换目标——术语表是参考不是替换表',
  );
  assert.ok(forbiddenBlock.includes('英文源'), 'forbidden-term 的提示应附上英文源供判断语境');
});

test('GLOSSARY.md 必须声明「参考，不是替换表」', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'i18n', 'GLOSSARY.md'), 'utf8');
  assert.ok(doc.includes('不是替换表'), 'GLOSSARY.md 缺少定位声明');
  assert.ok(doc.includes('禁止拿本表做脚本批量替换'), 'GLOSSARY.md 缺少批量替换禁令');
});

test('validateAgainstSchema: schema 的 pattern 写坏时报可读错误而不是抛栈', () => {
  const schema = { type: 'object', properties: { id: { type: 'string', pattern: '[' } } };
  const errors = validateAgainstSchema({ id: 'x' }, schema);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /\$\.id: schema 的 pattern 不是合法正则/);
});

test('validateAgainstSchema: 关键字的值形状写错必须报错而不是被曲解', () => {
  assert.throws(
    () => validateAgainstSchema({}, { type: 'object', properties: { a: { type: ['string', 'null'] } } }),
    /"type" 应是 string,实际是 array/,
  );
  assert.throws(
    () => validateAgainstSchema({}, { type: 'object', properties: [] }),
    /"properties" 应是 object,实际是 array/,
  );
  assert.throws(
    () => validateAgainstSchema({}, { type: 'object', required: 'id' }),
    /"required" 应是 array,实际是 string/,
  );
  assert.doesNotThrow(() => validateAgainstSchema({}, { type: 'object', additionalProperties: false }));
  assert.doesNotThrow(() =>
    validateAgainstSchema({}, { type: 'object', additionalProperties: { type: 'string' } }),
  );
  assert.throws(
    () => validateAgainstSchema({}, { type: 'object', additionalProperties: 'yes' }),
    /additionalProperties 只支持 boolean 或 schema 对象/,
  );
  assert.throws(
    () => validateAgainstSchema({}, { type: 'array', items: 'yes' }),
    /items 只支持 boolean 或 schema 对象/,
  );
});

test('normalizeForPunctuation: URL / 邮箱后紧跟半角标点 + 中文时留下正文边界', () => {
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('请访问 https://x.test,返回对话列表')), ',');
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('联系 a@x.com,重启后重试')), ',');
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('联系 a@x.com;然后重启')), ';');
  for (const t of [
    '见 https://a.test/x?ids=1,2&y=3 页面',
    '详见 https://a.example/b:8080 页面',
    '详见 config.json:12 行',
    '打开 https://a.test/p 查看',
    '邮件发到 ops@x.com 即可',
  ]) {
    assert.equal(findHalfWidthPunct(normalizeForPunctuation(t)), null, t);
  }
});

test('countOccurrences: 次数进 fingerprint 才能挡住「已冻结 key 里新增一处」', () => {
  assert.equal(countOccurrences('这个对话和那个会话', '会话'), 1);
  assert.equal(countOccurrences('会话结束后新建会话', '会话'), 2);
  assert.equal(countOccurrences('创建 Worker 后 worker 会启动', 'Worker'), 1);
  assert.equal(
    countOccurrences('创建 Worker 后 worker 会启动', 'Worker', { caseInsensitive: true }),
    2,
  );
  assert.equal(countOccurrences('用 ssh-agent 转发', 'Agent'), 0);
  assert.equal(countHalfWidthPunct('先这样,再那样,最后收尾'), 2);
});

test('validateAgainstSchema: boolean schema 的 false 必须恒失败', () => {
  assert.deepEqual(validateAgainstSchema(['x'], { type: 'array', items: true }), []);
  const errors = validateAgainstSchema(['x'], { type: 'array', items: false });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /schema 为 false,此处不允许任何值/);
  assert.match(
    validateAgainstSchema('x', { oneOf: [false, false] }).join(),
    /oneOf/,
  );
});

test('stripNonProse: 邮箱 local part 不能把紧贴在前面的中文正文吃掉', () => {
  const stripped = stripNonProse('返回worker联系a@x.com');
  assert.ok(stripped.includes('worker'), `正文被吞了:${JSON.stringify(stripped)}`);
  assert.ok(!stripped.includes('@'));
  assert.ok(!stripNonProse('联系 ops@x.com 即可').includes('@'));
});

test('ELLIPSIS_LOCALES 必须含 en', () => {
  assert.ok(ELLIPSIS_LOCALES.has('en'));
  for (const l of ['zh-CN', 'zh-TW', 'ja', 'ko']) assert.ok(ELLIPSIS_LOCALES.has(l), l);
});

test('countOccurrences: 默认大小写敏感,与 occursIn 同口径', () => {
  const text = '打开 project 目录后再看 Project 设置';
  assert.equal(countOccurrences(text, 'Project'), 1);
  assert.equal(occursIn(text, 'Project'), true);
  assert.equal(countOccurrences(text, 'Project', { caseInsensitive: true }), 2);
});

test('findHalfWidthPunct: 半角标点后有空格再接中文同样算违规', () => {
  assert.equal(findHalfWidthPunct('Keychain, 重启后自动恢复'), ',');
  assert.equal(findHalfWidthPunct('Keychain,重启后自动恢复'), ',');
  assert.equal(findHalfWidthPunct('a=1, b=2 的形式'), null);
  assert.equal(findHalfWidthPunct('GPT-4, Claude 两者'), null);
});

test('glossary.json: englishCopyExempt 可加载且不滥用', () => {
  const exempt = glossary.englishCopyExempt ?? {};
  makeEnglishCopyExemptChecker(exempt);
  const total = Object.values(exempt).reduce((sum, keys) => sum + keys.length, 0);
  assert.ok(total <= 12, `英文写法豁免已达 ${total} 条,请复核是否在用豁免绕过规则`);
});

test('glossary.json: punctuationExempt 格式合法且不滥用', () => {
  const list = glossary.punctuationExempt ?? [];
  for (const entry of list) {
    assert.match(entry, /^(desktop|mobile\/[a-zA-Z]+):.+$/, `豁免项格式非法:${entry}`);
  }
  assert.ok(list.length <= 5, `标点豁免已达 ${list.length} 条,请复核规则本身是否需要调整`);
});

test('countCaseMismatches: 只数错的那几处,不是术语出现的总次数', () => {
  assert.equal(countCaseMismatches('用 worker 再看 Worker', 'Worker'), 1);
  assert.equal(countCaseMismatches('用 worker 再看 worker', 'Worker'), 2);
  assert.equal(countCaseMismatches('用 Worker 再看 Worker', 'Worker'), 0);
});

test('stripNonProse: 较长扩展名的文件名同样要剥离', () => {
  for (const [text, gone] of [
    ['请编辑 worker.markdown 后重试', 'worker'],
    ['打开 plugin.properties', 'plugin'],
    ['见 agent.webmanifest', 'agent'],
  ]) {
    assert.ok(!stripNonProse(text).includes(gone), text);
  }
  assert.ok(stripNonProse('已用 1.5 GB').includes('1.5'));
});

test('空术语不能让计数函数挂死', () => {
  assert.equal(countOccurrences('任意文案', ''), 0);
  assert.equal(occursIn('任意文案', ''), false);
  assert.equal(countCaseMismatches('任意文案', ''), 0);
});

test('glossary.schema.json: 禁用词不允许为空串', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'i18n', 'glossary.schema.json'), 'utf8'));
  const bad = {
    ...glossary,
    terms: [{ ...glossary.terms[0], forbidden: { 'zh-CN': [''] } }],
  };
  assert.ok(
    validateAgainstSchema(bad, schema).length > 0,
    '空禁用词必须在 schema 阶段就被拒,不能让它走到计数函数',
  );
});

test('findHalfWidthPunct: 闭合的半角引号也算左边界,但要求右侧是中文', () => {
  assert.equal(findHalfWidthPunct('默认 "cindy",有重名时加后缀'), ',');
  assert.equal(findHalfWidthPunct("用 'plugin',再重启"), ',');
  assert.equal(findHalfWidthPunct('见 `worker`,然后继续'), ',');
  assert.equal(findHalfWidthPunct('英文 "note", then continue'), null);
  assert.equal(findHalfWidthPunct('(直接替换,不留原文),或用卡片'), ',');
});

test('findCaseMismatch: 标准词自带尾部 s 时不能把它当复数削掉', () => {
  assert.equal(findCaseMismatch('Full access', 'Full access'), null);
  assert.equal(findCaseMismatch('Credits', 'Credits'), null);
  assert.equal(countCaseMismatches('Full access', 'Full access'), 0);
  assert.equal(findCaseMismatch('full access', 'Full access'), 'full access');
  assert.equal(findCaseMismatch('credits', 'Credits'), 'credits');
  assert.equal(findCaseMismatch('两个 Workers', 'Worker'), null);
});

test('stripNonProse: 扩展名不设长度上限', () => {
  for (const [text, gone] of [
    ['见 worker.browserslistrc 配置', 'worker'],
    ['见 plugin.prettierignore 配置', 'plugin'],
    ['见 agent.gitattributes 配置', 'agent'],
  ]) {
    assert.ok(!stripNonProse(text).includes(gone), text);
  }
  assert.ok(stripNonProse('已用 1.5 GB').includes('1.5'));
});

test('normalizeForPunctuation: 文件名后的正文标点与 URL 后的省略号都要保留', () => {
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('编辑 config.json,然后重试')), ',');
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('编辑 config.json, 然后重试')), ',');
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('详见 config.json:12 行')), null);
  assert.equal(hasAsciiEllipsis(normalizeForPunctuation('Open https://x.test...')), true);
  assert.equal(hasAsciiEllipsis(normalizeForPunctuation('联系 a@x.com...然后重试')), true);
  assert.equal(hasAsciiEllipsis(normalizeForPunctuation('见 https://a.test/a.b.c 页面')), false);
});

test('findHalfWidthPunct: 连字符 / 下划线结尾的 code token 后也算左边界', () => {
  assert.equal(findHalfWidthPunct('保留前缀 cindy-,仅随应用内置的插件可用'), ',');
  assert.equal(findHalfWidthPunct('变量 foo_,然后继续'), ',');
  assert.equal(findHalfWidthPunct('a=1, b=2 的形式'), null);
  assert.equal(findHalfWidthPunct('GPT-4, Claude 两者'), null);
});

test('TOKEN_TAIL: 正文直接贴在 URL / 邮箱后面(连标点都没有)时也要截断', () => {
  assert.ok(stripNonProse('访问 https://x.test返回worker操作').includes('worker'));
  assert.ok(stripNonProse('联系 a@x.com然后worker操作').includes('worker'));
  assert.ok(!stripNonProse('访问 https://worker.test返回操作').includes('worker.test'));
  assert.equal(findHalfWidthPunct(normalizeForPunctuation('见 https://a.test:8080/x?ids=1,2 页面')), null);
});

test('findHalfWidthPunct: 句末的 ?/! 紧跟拉丁词也算(中文正文)', () => {
  assert.equal(findHalfWidthPunct('断开 Cindy AI?'), '?');
  assert.equal(findHalfWidthPunct('要重启 Cindy!'), '!');
  assert.equal(findHalfWidthPunct('确认删除 config?  '), '?');
  assert.equal(findHalfWidthPunct('Disconnect Cindy AI?'), null);
  assert.equal(findHalfWidthPunct('中文说明 note:'), null);
  assert.equal(findHalfWidthPunct('a=1, b=2 的形式'), null);
  assert.equal(findHalfWidthPunct('GPT-4, Claude 两者'), null);
});

test('countHalfWidthPunct: 两组形态互斥,同一个标点不会被数两次', () => {
  assert.equal(countHalfWidthPunct('重启 Keychain,然后继续'), 1);
  assert.equal(countHalfWidthPunct('断开 Cindy AI?'), 1);
  assert.equal(countHalfWidthPunct('确认删除（含历史）?'), 1);
  assert.equal(countHalfWidthPunct('重启 Keychain,然后断开 Cindy AI?'), 2);
});

test('makeSourceTermMatcher: 复数按英语真实形态展开', () => {
  assert.ok(sourceMentions('Configure system proxies here', 'Proxy'));
  assert.ok(sourceMentions('Use a Proxy', 'Proxy'));
  assert.ok(!sourceMentions('proxying requests', 'Proxy'));
  assert.ok(sourceMentions('Two processes exited', 'Process'));
  assert.ok(sourceMentions('no credits left', 'Credit'));
  assert.ok(sourceMentions('one credit left', 'Credit'));
  assert.ok(!sourceMentions('ssh-agent forwarding', 'Agent'));
  assert.ok(!sourceMentions('agent_id missing', 'Agent'));
  assert.equal(makeSourceTermMatcher(''), null);
  assert.equal(sourceMentions('anything', ''), false);
});

test('caseStandardFor: alsoAllowed 允许英文原词时同样要查大小写', () => {
  const skill = {
    en: 'Skill',
    translations: { 'zh-CN': '技能' },
    alsoAllowed: { 'zh-CN': [{ text: 'Skill', when: '技术语境' }] },
  };
  assert.equal(caseStandardFor(skill, 'zh-CN'), 'Skill');
  assert.equal(caseStandardFor(skill, 'ja'), null);
  const thread = {
    en: 'Thread',
    translations: { 'zh-CN': '对话' },
    alsoAllowed: { 'zh-CN': [{ text: 'thread', when: 'Codex 概念' }] },
  };
  assert.equal(caseStandardFor(thread, 'zh-CN'), null);
  assert.equal(caseStandardFor({ ...skill, checkCase: false }, 'zh-CN'), null);
  assert.equal(caseStandardFor({ en: 'Agent', translations: { 'zh-CN': 'Agent' } }, 'zh-CN'), 'Agent');
  assert.equal(caseStandardFor({ en: 'Agent', translations: { 'zh-CN': 'Agent' } }, 'en'), null);
});

test('GLOSSARY.md 不得把 --update-baseline 说成能登记新违规', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'i18n', 'GLOSSARY.md'), 'utf8');
  assert.ok(!/改为\s*`?decided`?[^\n]*再跑\s*`?--update-baseline`?[^\n]*冻结存量/.test(doc), doc.slice(0, 200));
  assert.ok(doc.includes('只删不加'), '文档要说清 --update-baseline 的方向性');
});

test('countStraightProseQuotes: 带连字符的协议名是代码字面量,不算违规', () => {
  const es = 'protocol admite "openai-chat", "openai-responses" y "google-generative-ai".';
  assert.equal(countStraightProseQuotes(es), 0);
});

test('countStraightProseQuotes: JSON 示例整条跳过(示例里的引号必须保持 ASCII)', () => {
  const es = 'también se admite el formato de objeto {"source": "local", "path": "…"}.';
  assert.equal(countStraightProseQuotes(es), 0);
});

test('countStraightProseQuotes: 正文里的普通单词引用要计入(不能当代码)', () => {
  assert.equal(countStraightProseQuotes('Adicionar condição "somente"'), 1);
  assert.equal(countStraightProseQuotes('Clicar em "Guardar" para continuar'), 1);
});

test('countStraightProseQuotes: camelCase 与 shell 示例仍不计', () => {
  assert.equal(countStraightProseQuotes('Defina "apiKey" no campo'), 0);
  assert.equal(countStraightProseQuotes('$ echo "hello"'), 0);
});

test('countStraightProseQuotes: 本语言引号本来就不计入', () => {
  assert.equal(countStraightProseQuotes('Pulse “Guardar” para continuar'), 0);
  assert.equal(countStraightProseQuotes('Appuyez sur « Enregistrer »'), 0);
});
