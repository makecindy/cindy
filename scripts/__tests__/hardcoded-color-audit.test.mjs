import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import matter from 'gray-matter';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findBareColors, matchBareColors } from '../shared/hardcoded-color-match.mjs';
import { addedLines, inspectFile, readExemptions, validateExemptions, objectPathAt, audit } from '../hardcoded-color-audit.mjs';
import { classifyDesignLayer, reportDesignLayers } from '../shared/design-layer-report.mjs';
import { resolvePosixShell } from '../lib/posix-shell.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exemptions = readExemptions(root);
const renderer = 'apps/desktop/src/renderer/';
// Fixed calendar day so narrow-exemption expiry never turns these cases into a time bomb.
const TODAY = '2026-10-30';
const inspect = (file, source) => inspectFile(file, source, new Set(source.split('\n').map((_, i) => i + 1)), exemptions, undefined, TODAY);
const archivedExemptions = JSON.parse(fs.readFileSync(path.join(root, 'scripts/hardcoded-color-exemptions.archive.json'), 'utf8')).entries;
const bash = resolvePosixShell('bash');
const runBash = script => bash ? spawnSync(bash, ['-e', '-c', script]) : null;

test('Tailwind palette candidates report light/dark variants without expanding blocking scope', () => {
  const hits = inspect(`${renderer}components/Example.tsx`, '<div className="bg-red-50 dark:bg-red-950/30 text-red-600 border-[var(--error-border)]" />');
  const palette = hits.filter(hit => hit.rule === 'named-palette-candidate');
  assert.deepEqual(palette.map(hit => hit.value), ['bg-red-50', 'bg-red-950/30', 'text-red-600']);
  assert.ok(palette.every(hit => hit.disposition === 'report'));
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, '// text-red-500\n<div className="text-[var(--error-fg)]" />'), []);
  // Braced className expressions (cn()/ternaries) are the same style context.
  const assembly = inspect(`${renderer}components/Example.tsx`,
    '<div className={cn("rounded-[4px]", danger && "bg-red-50 dark:text-red-600")} />');
  assert.deepEqual(assembly.filter(hit => hit.rule === 'named-palette-candidate').map(hit => hit.value), ['bg-red-50', 'text-red-600']);
  // Palette-shaped prose outside a className attribute is not a candidate:
  // plain strings, other attributes, class assembly outside an attribute, and
  // unparseable (fail-closed) expressions all stay out of the report.
  for (const source of [
    "const hint = '请用 text-red-500 标出错误';",
    '<div aria-label="text-red-500" className="text-[var(--error-fg)]" />',
    "const overlay = cn('bg-red-50');",
    '<div className={"bg-red-50"',
  ]) assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source).filter(hit => hit.rule === 'named-palette-candidate'), [], source);
});

test('semantic colours, PR prose, URL and comments are not literals; numeric hex still is', () => {
  for (const source of ['hsl(var(--destructive))', 'hsla(var(--x) / .5)', 'rgb(var(--x))',
    'color-mix(in srgb, var(--a), var(--b))', 'PR #4135', '/* #4135 */',
    '// #4108\nconst link = "https://github.com/x/y/pull/4135";',
    '[#4022](https://github.com/x/y/pull/4022)', 'const label = "PR #4135";',
    // A label longer than the bounded context window is still prose, not a colour.
    '[#4022' + ' text'.repeat(220) + '](https://example.org)',
    '<a href="#fff">Link</a>', '&#229;', '#face { color: var(--x); }']) assert.deepEqual(matchBareColors(source), [], source);
  for (const value of ['#fff', '#1234', '#123456', '#12345678', 'rgb(1, 2, 3)', 'hsl(120 10% 20%)', 'oklch(.4 .2 120)']) {
    assert.deepEqual(matchBareColors(`const style = { color: '${value}' };`), [value]);
  }
});

test('markdown link labels after multiline template literals remain excluded', () => {
  const source = 'const note = `first line\nsecond line`;\nconst label = "[#4022](pr.md)";';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

test('nested image label remains inside its enclosing Markdown link label', () => {
  const source = 'const label = "[#4022 ![CI](badge.svg)](https://example.org)";';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

test('long source-string link labels stay excluded beyond the bounded context window', () => {
  const source = 'const label = "[#4022' + ' text'.repeat(220) + '](https://example.org)";';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

test('Markdown expressions are skipped only in JSX text and TypeScript value context survives postfix non-null', () => {
  const quotedBraces = 'const label = "[#4022 fix {key} docs](pr.md)";';
  assert.deepEqual(matchBareColors(quotedBraces), [], quotedBraces);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, quotedBraces), [], quotedBraces);
  const nestedJsx = 'const view = <p><span>([#4022](pr.md))</span></p>;';
  assert.deepEqual(matchBareColors(nestedJsx), [], nestedJsx);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, nestedJsx), [], nestedJsx);
  const postfix = 'const ratio = count! / 2; const label = "[#4022](https://example.org)";';
  assert.deepEqual(matchBareColors(postfix), [], postfix);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, postfix), [], postfix);
  const executable = `const view = <p>[{(node.style.color = '#fff', 'copy')}](help.md)</p>;`;
  assert.deepEqual(matchBareColors(executable), ['#fff']);
  assert.equal(inspect(`${renderer}components/Example.tsx`, executable).find(hit => hit.rule === 'bare-color')?.disposition, 'block');
});

test('unquoted Markdown and JSX text links remain excluded', () => {
  for (const source of [
    'See [#4022](pr.md)',
    'const view = <p>[#4022](pr.md)</p>;',
    'const view = [#4022](pr.md);',
    'const view = {ok && [#4022](pr.md) };',
  ]) {
    assert.deepEqual(matchBareColors(source), [], source);
    assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
  }
});

test('a completed non-link bracket cannot exempt a later color declaration', () => {
  const source = "const css = `[data-x] { color: #fff; } .hint::after { content: '](help.md)'; }`;";
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const findings = inspect(`${renderer}components/Example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].value, '#fff');
  assert.equal(findings[0].disposition, 'block');
});

test('parentheses in a quoted Markdown title do not unbalance the destination', () => {
  const source = `const label = '[#4022](pr.md "Open (draft")';`;
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

test('Markdown links in interpolated templates do not exempt executable style expressions', () => {
  const source = "const label = `[${render({ color: '#fff' })}](help.md)`;";
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const findings = inspect(`${renderer}components/Example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].value, '#fff');
  assert.equal(findings[0].disposition, 'block');
});

test('quotes inside a RegExp literal do not consume Markdown labels on following lines', () => {
  const source = String.raw`const pattern = /['"]/g;
const label = "[#4022](pr.md)";`;
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry and observable result: matchBareColors keeps division-heavy source color-free.
// - Bug basis: PR #8543 review; the former RegExp-prefix check copied every source prefix.
// - Existing coverage gap: existing Markdown tests contain few slashes and did not catch quadratic prefix work.
// - Minimal failure input: 20,000 repetitions of "a/b;".
// - Tier: unit; an instrumented String.slice count checks work complexity without a timing threshold.
test('division-heavy source does not rescan the full prefix for each slash', () => {
  const source = 'a/b;'.repeat(20_000);
  const originalSlice = String.prototype.slice;
  let prefixCopies = 0;
  String.prototype.slice = function (start, ...args) {
    if (start === 0 && typeof args[0] === 'number' && args[0] > 64) prefixCopies++;
    return Reflect.apply(originalSlice, this, [start, ...args]);
  };
  let values;
  try {
    values = matchBareColors(source);
  } finally {
    String.prototype.slice = originalSlice;
  }
  assert.deepEqual(values, []);
  assert.equal(prefixCopies, 0);
});

// Test value
// - Production entry and observable result: inspectFile does not block a PR number in JSX title text.
// - Bug basis: PR #8543 review; JSX closing-tag slashes were mistaken for RegExp starts.
// - Existing coverage gap: the existing RegExp fixture had no closing JSX tag before its Markdown label.
// - Minimal failure input: JSX closing tags followed by title="[#4022](pr.md)".
// - Tier: unit; invokes the production added-line inspector and the shared matcher.
test('JSX closing tags do not make later Markdown title numbers look like colors', () => {
  const source = 'const view = <><span></span><p title="[#4022](pr.md)">copy</p></>;';
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry and observable result: inspectFile continues blocking a literal HEX after JSX copy with an apostrophe.
// - Bug basis: PR #8543 review; JSX text "Don't" was mistaken for a source-string opener.
// - Existing coverage gap: no case put JSX text before separate strings whose brackets could hide a style literal.
// - Minimal failure input: JSX contraction, bracket strings, then color: "#fff".
// - Tier: unit; calls both matchBareColors and the production added-line inspector.
test('JSX text apostrophes do not let unrelated strings exempt a real HEX color', () => {
  const source = 'const title = <p>Don\'t</p>; const before = "["; const style = { color: "#fff" }; const after = "](help.md)";';
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const findings = inspect(`${renderer}components/Example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].value, '#fff');
  assert.equal(findings[0].disposition, 'block');
});

// Test value
// - Production entry: a TypeScript generic call must not make later source text look like JSX copy.
// - Bug basis: `Array.of<string>(...)` was treated as an opening JSX element and joined separate strings.
// - Existing gap: no generic call before independently bracketed strings and an executable color.
// - Minimal input: generic call, then color literal, then Markdown suffix.
// - Tier: unit; asserts matcher and added-line inspector.
test('TypeScript generic calls do not let separate strings exempt a real HEX color', () => {
  const source = `const values = Array.of<string>('['); const style = { color: '#fff' }; const suffix = '](help.md)';`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const findings = inspect(`${renderer}components/Example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].disposition, 'block');
});

// Test value
// - Production entry and observable result: a PR number in a valid Markdown label after prose stays excluded.
// - Bug basis: PR #8543 review; the computed-call heuristic rejected the label because prose preceded "[".
// - Existing coverage gap: Markdown labels were tested at the start of literals, not adjacent to ordinary copy.
// - Minimal failure input: "See[#4022](pr.md)".
// - Tier: unit; calls matchBareColors and inspectFile.
test('Markdown link labels remain excluded when adjacent to prose', () => {
  const source = 'const label = "See[#4022](pr.md)";';
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry: inspectFile must continue excluding PR labels after a division expression.
// - Bug basis: member property `in` was treated as the regex-prefix keyword, hiding later link text.
// - Existing gap: no property-name division before a Markdown PR label.
// - Minimal input: `stats.in / 2` followed by `[#4022](...)`.
// - Tier: unit; assert matcher and production added-line audit.
test('member property names do not turn division into a regex that hides a PR label', () => {
  const source = 'const ratio = stats.in / 2; const label = "[#4022](https://example.org)";';
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry: inspectFile should not block a CSS ID selector with a long whitespace run before `{`.
// - Bug basis: bounded forward context used to drop the selector's opening brace after 1024 spaces.
// - Existing gap: selector look-ahead had no long-whitespace regression.
// - Minimal input: a CSS `#face` ID followed by 1025 spaces and a declaration block.
// - Tier: unit; assert matcher and production added-line audit.
test('CSS ID selector lookahead crosses long whitespace without reporting a color', () => {
  const source = 'const css = "#face' + ' '.repeat(1025) + '{ color: var(--x); }";';
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry: inspectFile must block HEX inside JSX expressions embedded in link-like copy.
// - Bug basis: PR #8543 review; the JSX text label scanner carried `[` across `{ ... }`.
// - Existing gap: no Markdown-looking label whose text crossed an executable JSX expression.
// - Minimal input: expression assigning a style color between `[` and `](...)`.
// - Tier: unit; checks matcher and added-line audit.
test('JSX expressions break Markdown label exemptions', () => {
  const source = "const view = <p>[{(node.style.color = '#fff', 'copy')}](help.md)</p>;";
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const findings = inspect(`${renderer}components/Example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].value, '#fff');
  assert.equal(findings[0].disposition, 'block');
});

// Test value
// - Production entry: inspectFile keeps PR link labels excluded after an earlier `<` comparison.
// - Bug basis: PR #8543 review; one failed JSX probe incorrectly disabled later, valid JSX probes.
// - Existing gap: no failed comparison probe before an independent JSX text node.
// - Minimal input: `a < b`, a template literal, and a later `<p>[#4022](pr.md)</p>`.
// - Tier: unit; checks matcher and added-line audit.
test('raw-text mode stays linear on dotted prose-like input', () => {
  const source = 'a.'.repeat(8000) + 'a';
  const start = performance.now();
  matchBareColors(source);
  assert.ok(performance.now() - start < 500, 'raw-text detection must not rescan dotted suffixes');
});

test('Markdown link exclusions survive mixed prose and fenced examples', () => {
  const source = [
    'This prose mentions {key}, an assignment = example, and the type keyword.',
    'See [#4022](https://github.com/makecindy/cindy/pull/4022).',
    '```ts',
    'type Example = { color: "#fff" };',
    '```',
  ].join('\n');
  const findings = inspect('docs/design-rules/design-governance.md', source).filter(hit => hit.value === '#4022');
  assert.deepEqual(findings, []);
});

test('generic arrow declarations do not create JSX text link exemptions', () => {
  const source = "const id = <T extends unknown>(x: T) => x; render('[', node.style.color = '#fff', '](help.md)');";
  assert.deepEqual(matchBareColors(source), ['#fff']);
});

test('control-flow regex statements preserve later PR-link exclusions', () => {
  const source = "if (ok) /['\"']/u.test(value); const label = '[#4022](pr.md)';";
  assert.deepEqual(matchBareColors(source), []);
});

test('a failed JSX probe stays local and does not suppress later tag text', () => {
  const source = 'const smaller = a<b; const token = `' + '{`' + '`; const view = <p>[#4022](pr.md)</p>;';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

test('markdown labels are the innermost brackets, not the surrounding statement', () => {
  for (const [source, values] of [
    ["const rows = [{ color: '#fff', help: '[Guide](https://example.org)' }];", ['#fff']],
    ["const rows = [{ backgroundColor: '#123456', help: '[Docs](https://example.org)' }];", ['#123456']],
    ["const rows = [{ color: '#fff', help: '[a [b] c](https://example.org)' }];", ['#fff']],
  ]) assert.deepEqual(matchBareColors(source), values, source);
  // The link label itself stays excluded, including a long one.
  assert.deepEqual(matchBareColors('[#4022](https://github.com/x/y/pull/4022)'), []);
});

test('Markdown bracket matching does not cross source string boundaries', () => {
  const source = `const config = { prefix: '[', color: '#fff', suffix: '](help.md)' };`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  assert.deepEqual(matchBareColors("const link = '[#fff](help.md)';"), []);
});

test('Markdown link labels stay inside their source literal and target', () => {
  const cases = [
    ['const label = "[#4022' + ' text'.repeat(220) + '](https://example.org)";', []],
    ['const label = "[#4022 ![CI](badge.svg)](https://example.org)";', []],
    [`const help = '[Guide](/[)'; const style = { color: '#fff' }; const tail = '](url)';`, ['#fff']],
    [`const config = { prefix: '[', color: '#fff', suffix: '](help.md)' };`, ['#fff']],
    [`const label = "[#4022 user's title](pr.md)";`, []],
    [`const prefix = '[Guide]('; const label = '[#4022](pr.md)';`, []],
  ];
  for (const [source, expected] of cases) {
    assert.deepEqual(matchBareColors(source), expected, source);
  }
});

test('numeric colour functions need a colour-bearing context; plain strings are prose', () => {
  for (const source of [
    "const label = 'RGB(1, 2, 3)';", "const label = 'hsl(120, 10%, 20%)';",
    "title: 'rgb(1, 2, 3) format example'", '帮助文案：支持 RGB(1, 2, 3) 与 HEX 两种写法',
  ]) assert.deepEqual(matchBareColors(source), [], source);
  for (const [source, values] of [
    ["const style = { backgroundColor: 'rgb(1, 2, 3)' };", ['rgb(1, 2, 3)']],
    ["const strokeColor = 'hsl(120 10% 20%)';", ['hsl(120 10% 20%)']],
    ["panel.style.boxShadow = '0 0 0 rgba(0,0,0,0)';", ['rgba(0,0,0,0)']],
    ['<circle fill="rgb(1,2,3)" />', ['rgb(1,2,3)']],
    ["'--panel-shadow':\n    'inset 0 1px 0 rgb(1 2 3)',", ['rgb(1 2 3)']],
    ["backgroundImage: 'linear-gradient(rgb(1,2,3), var(--x))'", ['rgb(1,2,3)']],
  ]) assert.deepEqual(matchBareColors(source), values, source);
});

test('large generated lines are scanned without quadratic prefix copies (#8369)', () => {
  // The production entry is findBareColors, and the observable contract is
  // that every literal is still reported. The old implementation copied the
  // complete source prefix for each match, so this repeated generated line
  // reliably exceeded the CI budget before the bounded-context fix.
  const source = 'color:#fff;'.repeat(100_000);
  const startedAt = performance.now();
  const hits = findBareColors(source);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(hits.length, 100_000);
  assert.ok(elapsedMs < 5_000, `scan took ${Math.round(elapsedMs)}ms`);

  // Unmatched brackets must not make the label pre-scan quadratic: the old
  // /\[[^\]\n]*\]\(/g retried the whole remaining line at every `[`.
  const brackets = '['.repeat(80_000);
  const bracketStartedAt = performance.now();
  assert.deepEqual(findBareColors(brackets), []);
  const bracketElapsed = performance.now() - bracketStartedAt;
  assert.ok(bracketElapsed < 2_000, `unmatched brackets took ${Math.round(bracketElapsed)}ms`);
});

test('failed JSX tag probes and many Markdown links stay linear and do not overflow', () => {
  const comparisons = 'a<b;'.repeat(10_000);
  const comparisonStarted = performance.now();
  assert.deepEqual(findBareColors(comparisons), []);
  assert.ok(performance.now() - comparisonStarted < 2_000, 'failed tag probes rescanned the source suffix');

  const linkedSource = `const label = "${'[x](u)'.repeat(150_000)}";`;
  assert.doesNotThrow(() => assert.deepEqual(findBareColors(linkedSource), []));
});

test('nested fallback and mixed expressions report each literal at its real location', () => {
  const source = `// PR #4135\nconst a = 'hsl(var(--x,\n  var(--y, #123456)))';\nconst b = 'color-mix(in srgb, var(--x), rgb(1, 2, 3))';`;
  assert.deepEqual(matchBareColors(source), ['#123456', 'rgb(1, 2, 3)']);
  const hits = inspect(`${renderer}components/ui/example.tsx`, source).filter(f => f.rule === 'bare-color');
  assert.equal(hits.length, 2);
  assert.deepEqual([hits[0].line, hits[0].column], [3, 12]);
  assert.ok(hits.every(f => f.disposition === 'block' && f.reason && f.suggestion.includes('themes/colors.ts')));
  const mixed = 'hsl(var(--x, #fff)) rgb(1,2,3)';
  assert.deepEqual(findBareColors(mixed).map(h => mixed.slice(h.index, h.end)), ['#fff', 'rgb(1,2,3)']);
});

test('the live exemption table only holds narrow, dated entries; retired whole-file records live in the archive', () => {
  assert.ok(exemptions.length > 0);
  assert.ok(exemptions.every(e => Array.isArray(e.matches) && e.matches.length && /^\d{4}-\d{2}-\d{2}$/.test(e.reviewDate)));
  assert.ok(archivedExemptions.length > 0 && archivedExemptions.every(e => e.matches === undefined));
});

test('an expired narrow exemption stops approving new lines', () => {
  const entry = { glob: `${renderer}styles/expiry.css`, reason: 'fixture', owner: 'test', reviewDate: '2026-09-17',
    matches: [{ value: '#123456', before: 'color:\\s*' }] };
  const source = '.a { color: #123456; }';
  const run = today => inspectFile(entry.glob, source, new Set([1]), [entry], undefined, today).filter(f => f.rule === 'bare-color');
  assert.equal(run('2026-09-17')[0].disposition, 'allowed');
  const [expired] = run('2026-09-18');
  assert.equal(expired.disposition, 'block');
  assert.match(expired.reason, /expired on 2026-09-17/);
  assert.throws(() => validateExemptions([{ ...entry, reviewDate: 'soon' }]), /Invalid reviewDate/);
});

test('every old exempt Desktop consumer rejects an unapproved new colour', () => {
  for (const e of archivedExemptions.filter(e => e.glob.startsWith(renderer) && !e.glob.includes('/themes/') && !e.glob.includes('__tests__') && !e.glob.includes('/assets/'))) {
    const file = e.glob.replace('*', 'NewConsumer');
    const hits = inspect(file, `const style = { color: '#123abc' };`).filter(f => f.rule === 'bare-color');
    assert.equal(hits[0]?.disposition, 'block', e.glob);
  }
});

test('old approved Toast, hljs, composer and asset values are narrow, not file bypasses', () => {
  const cases = [
    ['components/ui/toast/Toast.tsx', "export const VARIANT_MAP = { info: { color: '#417CDD' } };", 'allowed'],
    ['components/ui/toast/Toast.tsx', "const OTHER_MAP = { color: '#417CDD' };", 'block'],
    ['components/ui/toast/Toast.tsx', "export const VARIANT_MAP = { error: { color: '#417CDD' } };", 'block'],
    ['components/ui/toast/Toast.tsx', "backgroundColor: '#417CDD',", 'block'],
    ['components/ui/toast/Toast.tsx', "background-color: '#417CDD';", 'block'],
    ['components/ui/toast/Toast.tsx', "export const VARIANT_MAP = { info: { color: '#417CCE' } };", 'block'],
    ['styles/globals.css', '[data-theme="cindy-dark"] .hljs-section { color: #2573ec; }', 'allowed'],
    ['styles/globals.css', '.new-control { color: #2573ec; }', 'block'],
    // The composer fallback exemption expired on 2026-09-17 (“集成收口删”) and was not renewed.
    ['components/new-chat/ChatInput.tsx', "'var(--composer-pill-bg, #FCFCFC)'", 'block'],
    ['components/new-chat/ChatInput.tsx', "'var(--composer-pill-bg, #123abc)'", 'block'],
    ['components/new-chat/ChatInput.tsx', "'var(--other-bg, #FCFCFC)'", 'block'],
    ['components/settings/AgentIslandSection.tsx', "export const MASCOT_PREVIEW_CONFIGS = { cindy: { eyeColor: 'rgb(107 61 50)' } };", 'allowed'],
    ['components/settings/AgentIslandSection.tsx', "const PREVIEW = { eyeColor: 'rgb(107 61 50)' };", 'block'],
    ['components/settings/AgentIslandSection.tsx', "export const MASCOT_PREVIEW_CONFIGS = { erika: { eyeColor: 'rgb(107 61 50)' } };", 'block'],
    ['components/settings/AgentIslandSection.tsx', "background: 'rgb(107 61 50)'", 'block'],
  ];
  for (const [file, source, expected] of cases) assert.equal(inspect(renderer + file, source).find(f => f.rule === 'bare-color')?.disposition, expected, source);
  // The binding is structural: the same file's own object resolves to the
  // approved path, so the real sources stay allowed while lookalikes block.
  const toast = fs.readFileSync(path.join(root, renderer, 'components/ui/toast/Toast.tsx'), 'utf8');
  assert.deepEqual(objectPathAt(toast, toast.indexOf("'#417CDD'")), ['VARIANT_MAP', 'info']);
  assert.deepEqual(objectPathAt("const OTHER_MAP = { color: '#417CDD' };", 28), ['OTHER_MAP']);
  const anonymous = 'registerColor("md-table-bg", { light: "#fff" });';
  assert.deepEqual(objectPathAt(anonymous, anonymous.indexOf('"#fff"')), []);
  const css = fs.readFileSync(path.join(root,renderer,'styles/globals.css'),'utf8');
  const approvedSelectors = inspect(renderer+'styles/globals.css',css).filter(f=>f.rule==='bare-color' && f.disposition==='allowed');
  assert.deepEqual(approvedSelectors.map(f=>f.value),['#2573ec','#c9d1d9']);
  for (const file of ['components/ui/toast/Toast.tsx', 'components/settings/AgentIslandSection.tsx', 'components/settings/WorkLouderCodexKeyboardLayout.tsx']) {
    const source = fs.readFileSync(path.join(root, renderer + file), 'utf8');
    const hits = inspect(renderer + file, source).filter(f => f.rule === 'bare-color');
    assert.ok(hits.length > 0);
    assert.ok(hits.every(f => f.disposition === 'allowed'), JSON.stringify(hits.filter(f => f.disposition !== 'allowed')));
  }
});

test('source/fixture, non-UI reports and same-line mixed references retain distinct scopes', () => {
  for (const file of [`${renderer}themes/colors.ts`, `${renderer}themes/builtin/custom.ts`, `${renderer}__tests__/sample.test.ts`]) {
    assert.equal(inspect(file, "color: '#fff'")[0].disposition, 'allowed');
  }
  assert.equal(inspect('packages/device-link/src/sample.ts', "const example = '#fff'")[0].disposition, 'report');
  assert.equal(inspect(`${renderer}components/ui/sample.tsx`, "'hsl(var(--x))' + '#fff'")[0].disposition, 'block');
});

test('registered values, unknown classification, missing evidence, hit and indicator layers stay distinct', () => {
  for (const [member, good, bad] of [['keycap', '4px', 'full'], ['usage-token-bar', '2px', 'full'],
    ['usage-heatmap-day', '2px', '4px'], ['workflow-status-cell', '2px', 'full'],
    ['system-category-square', '2px', 'none'], ['ordinary-action', 'full', 'lg'], ['container', 'xl', 'full'], ['textarea', 'lg', 'full']]) {
    assert.equal(classifyDesignLayer({member, radius: good, evidence: true}).classification, 'registered-value');
    assert.equal(classifyDesignLayer({member, radius: bad, evidence: true}).classification, 'registered-value-violation');
    assert.equal(classifyDesignLayer({member, radius: good}).classification, 'missing-evidence');
  }
  assert.equal(classifyDesignLayer({member: 'some-button', radius: '4px'}).classification, 'unknown');
  assert.equal(classifyDesignLayer({member: 'usage-token-bar', layer: 'hit', radius: 'none'}).classification, 'pending-target');
  assert.equal(classifyDesignLayer({layer: 'indicator'}).classification, 'interaction-indicator');
  const source = '<button className="rounded-[4px]" aria-label="chart" />';
  assert.equal(reportDesignLayers('new.tsx', source, new Set([1]), () => ({line:1,column:1}))[0].classification, 'unknown');
  const chart = '<span data-usage-mark="usage-token-bar" className="rounded-full" />';
  assert.equal(inspect(`${renderer}components/settings/usage/UsageTokenBars.tsx`, chart)[0].classification, 'registered-value-violation');
  assert.equal(inspect(`${renderer}components/settings/usage/UsageTokenBars.tsx`, chart)[0].disposition, 'report');
});

test('malformed diff/config and invalid refs fail closed', () => {
  assert.throws(() => addedLines('@@ broken @@'), /Malformed/);
  assert.throws(() => audit({baseRef:'not-a-real-ref'}));
  assert.throws(() => audit({baseRef:'HEAD; printf nope'}));
});

test('spacing reports distinguish real generated references, unknown variables and mixed values', () => {
  const file = renderer + 'components/new-chat/PermissionPrompt.tsx';
  for (const [value, classification] of [
    ['p-[var(--space-4)]', 'spacing-source-reference'],
    ['gap-x-[var(--space-2)]', 'spacing-source-reference'],
    ['gap-y-[var(--space-0_5)]', 'spacing-source-reference'],
    ['hover:ps-[var(--space-4)]', 'spacing-source-reference'],
    ['pl-[var(--space-input-lg)]', 'spacing-source-reference'],
    ['md:!gap-y-[13px]', 'literal-spacing'],
    ['py-[1px]', 'literal-spacing'],
    ['pe-[.5rem]', 'literal-spacing'],
    ['gap-x-[var(--spacing-2)]', 'unknown-spacing-reference'],
    ['p-[var(--space-999)]', 'unknown-spacing-reference'],
    ['p-[var(--text-14)]', 'unknown-spacing-reference'],
    ['p-[var(--size-input-lg)]', 'unknown-spacing-reference'],
    ['px-[calc(var(--space-4)+1px)]', 'mixed-spacing-expression'],
    ['p-[var(--space-4,13px)]', 'mixed-spacing-expression'],
    ['p-[var(--space-4,initial)]', 'mixed-spacing-expression'],
    ['p-[var(--space-4,auto)]', 'mixed-spacing-expression'],
    ['p-[var(--space-4,var(--space-2))]', 'mixed-spacing-expression'],
    ['p-[calc(var(--space-4)*2)]', 'mixed-spacing-expression'],
    ['gap-[calc(var(--space-4)-var(--space-2))]', 'spacing-expression'],
    ['p-[calc(var(--space-4)_+_env(safe-area-inset-top))]', 'mixed-spacing-expression'],
    ['p-[calc(min(var(--space-2),var(--space-4)))]', 'mixed-spacing-expression'],
    ['p-[var(--space-4,var(--missing))]', 'unknown-spacing-reference'],
    ['p-[env(safe-area-inset-top)]', 'unclassified-spacing'],
    ['p-[calc(100%-4px)]', 'unclassified-spacing'],
    ['mt-[var(--space-4)]', 'spacing-source-reference'],
    ['space-x-[var(--space-4)]', 'spacing-source-reference'],
    ['space-y-[4px]', 'literal-spacing'],
    ['ms-[var(--space-4,initial)]', 'mixed-spacing-expression'],
    ['mt-[3px]', 'literal-spacing'],
    ['mx-[7px]', 'literal-spacing'],
    ['me-[13px]', 'literal-spacing'],
    ['p-[14px_16px]', 'literal-spacing'],
    ['px-[8px_12px]', 'literal-spacing'],
    ['p-[-14px_-16px]', 'literal-spacing'],
    ['p-[1lh]', 'literal-spacing'],
    ['mt-[2dvh]', 'literal-spacing'],
    ['gap-[1cqw]', 'literal-spacing'],
    ['p-[12PX]', 'literal-spacing'],
    ['p-[17pt]', 'literal-spacing'],
    ['p-[1lh_2dvh]', 'literal-spacing'],
  ]) {
    const source = `<div className="${value}" />`;
    const [hit] = inspect(file, source);
    assert.equal(hit?.classification, classification, value);
    assert.equal(hit.disposition, 'report');
    assert.equal(hit.rule, 'role-spacing');
    assert.equal(hit.line, 1);
    assert.equal(source.slice(hit.column - 1, hit.column - 1 + hit.value.length), hit.value);
    assert.match(hit.suggestion, /foundations.spacing/);
    assert.doesNotMatch(hit.suggestion, /radius overrides/);
  }
  for (const value of ['p-4', 'm-4', 'mt-2', 'gap-x-2', 'gap-y-2', 'space-x-2', 'space-y-reverse', 'gapx-[13px]', 'gapy-[13px]']) {
    assert.deepEqual(inspect(file, `<div className="${value}" />`), [], value);
  }
  const source = '// gap-x-[13px]\n<div className="gap-x-[13px]" />\n<div className="p-[var(--space-4)]" />';
  const result = inspectFile(file, source, new Set([3]), exemptions);
  assert.equal(result.length, 1);
  assert.equal(result[0].line, 3);
  assert.equal(result[0].classification, 'spacing-source-reference');
});

test('worktree includes staged, unstaged and untracked source; commit mode excludes them', t => {
  // Isolated Git fixture only. No task-branch commit/index/worktree is changed.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-design-audit-'));
  t.after(() => fs.rmSync(temp, {recursive:true,force:true}));
  const run = (...args) => execFileSync('git', args, {cwd:temp,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
  run('init', '-q');
  fs.mkdirSync(path.join(temp,'scripts'),{recursive:true});
  fs.writeFileSync(path.join(temp,'scripts/hardcoded-color-exemptions.json'),'[]');
  const file = renderer + 'sample.tsx';
  fs.mkdirSync(path.dirname(path.join(temp,file)),{recursive:true});
  fs.writeFileSync(path.join(temp,file), "const a = 'var(--surface)';\n");
  run('add','.');
  const tree = run('write-tree');
  const commit = execFileSync('git', ['-c','user.name=Test Fixture','-c','user.email=fixture@example.invalid','commit-tree',tree,'-m','isolated test fixture'],{cwd:temp,encoding:'utf8'}).trim();
  run('update-ref','HEAD',commit);
  fs.appendFileSync(path.join(temp,file), "const b = '#123abc';\n"); run('add',file);
  fs.appendFileSync(path.join(temp,file), "const c = 'var(--x, #abc123)';\n");
  fs.writeFileSync(path.join(temp,renderer+'new.tsx'), "const style = { color: 'rgb(4,5,6)' };\n");
  fs.writeFileSync(path.join(temp,renderer+'plain.tsx'), "const label = 'RGB(1, 2, 3)';\n");
  // The isolated repo carries its own contract inputs: audit({root}) must
  // read and hash bindings and the DTCG source from root, not this checkout.
  const bindings = 'packages/design-tokens/src/desktop-bindings.json';
  const dtcg = 'packages/design-tokens/src/semantic/foundations.json';
  fs.mkdirSync(path.dirname(path.join(temp, bindings)), {recursive:true});
  fs.copyFileSync(path.join(root, bindings), path.join(temp, bindings));
  fs.mkdirSync(path.dirname(path.join(temp, dtcg)), {recursive:true});
  fs.copyFileSync(path.join(root, dtcg), path.join(temp, dtcg));
  const result = audit({root:temp,baseRef:commit,worktree:true});
  assert.equal(result.counts.unexpected,3);
  assert.deepEqual(result.findings.filter(f=>f.file===file).map(f=>f.line),[2,3]);
  // Plain-string function colours in an untracked renderer file are prose,
  // not palette values: no finding, so verify does not fail on help text.
  assert.deepEqual(result.findings.filter(f=>f.file===renderer+'plain.tsx'),[]);
  assert.equal(audit({root:temp,baseRef:commit}).counts.unexpected,0);
  assert.equal(audit({root:temp,baseRef:commit,worktree:true}).candidateHash,result.candidateHash);
  // The isolated root's own bindings drive classification and fail-closed
  // validation — a custom valid source registers, and corruption introduced
  // between two audit calls must not be served from any stale copy.
  const localBindings = JSON.parse(fs.readFileSync(path.join(root, bindings), 'utf8'));
  localBindings.foundations.css['space-local'] = 'semantic.foundations.space-local';
  fs.writeFileSync(path.join(temp,bindings), JSON.stringify(localBindings));
  const localDtcg = JSON.parse(fs.readFileSync(path.join(root, dtcg), 'utf8'));
  localDtcg.semantic.foundations['space-local'] = { $type: 'dimension', $value: '{reference.foundations.space-4}' };
  fs.writeFileSync(path.join(temp,dtcg), JSON.stringify(localDtcg));
  fs.writeFileSync(path.join(temp,renderer+'LocalSpacing.tsx'), 'export const L = <div className="p-[var(--space-local)]" />;\n');
  const local = audit({root:temp,baseRef:commit,worktree:true});
  assert.equal(local.findings.find(f=>f.rule==='role-spacing')?.classification,'spacing-source-reference');
  fs.writeFileSync(path.join(temp,bindings),'{bad json');
  assert.throws(()=>audit({root:temp,baseRef:commit,worktree:true}));
  fs.copyFileSync(path.join(root, bindings), path.join(temp, bindings));
  fs.copyFileSync(path.join(root, dtcg), path.join(temp, dtcg));
  fs.rmSync(path.join(temp,renderer+'LocalSpacing.tsx'));
  // Execute the real CLI against this isolated candidate, then the actual CI
  // aggregation shell. A process failure must not turn into a green summary.
  for (const rel of ['hardcoded-color-audit.mjs', 'shared/hardcoded-color-match.mjs', 'shared/design-layer-report.mjs']) {
    const target = path.join(temp, 'scripts', rel);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.copyFileSync(path.join(root, 'scripts', rel), target);
  }
  const cli = (...args) => spawnSync(process.execPath, ['scripts/hardcoded-color-audit.mjs', ...args], {cwd:temp,encoding:'utf8'});
  const failed = cli('--base-ref',commit,'--worktree','--json');
  assert.equal(failed.status,1,failed.stderr);
  assert.equal(JSON.parse(failed.stdout).counts.unexpected,3);
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,0);
  assert.equal(cli('--base-ref',commit,'--head-ref',commit).status,0);
  for (const args of [['--base-ref'], ['--bogus'], ['--base-ref','missing-ref'], ['--head-ref',commit,'--worktree']]) assert.equal(cli(...args).status,2);
  const workflow = matter.engines.yaml.parse(fs.readFileSync(path.join(root,'.github/workflows/ci.yml'),'utf8'));
  const summary = workflow.jobs.verify.steps[0];
  for (const checks of ['success','failure','cancelled','skipped']) {
    for (const shards of ['success','failure','cancelled','skipped']) {
      // Windows' bash.exe is a WSL shim and does not forward Node's ad-hoc
      // environment object. Set fixture values inside the shell script so
      // this contract test behaves the same on Windows and Linux.
      const aggregateScript = summary.run
        .replaceAll('$VERIFY_CHECKS_RESULT', checks)
        .replaceAll('$LINUX_UNIT_SHARDS_RESULT', shards);
      const aggregate = runBash(aggregateScript);
      if (!aggregate) return t.skip('Git Bash is unavailable on this host');
      assert.equal(aggregate.status === 0, checks === 'success' && shards === 'success');
    }
  }
  const propagatedScript = summary.run
    .replaceAll('$VERIFY_CHECKS_RESULT', failed.status ? 'failure' : 'success')
    .replaceAll('$LINUX_UNIT_SHARDS_RESULT', 'success');
  const propagated = runBash(propagatedScript);
  if (!propagated) return t.skip('Git Bash is unavailable on this host');
  assert.notEqual(propagated.status,0);
  fs.writeFileSync(path.join(temp,'scripts/hardcoded-color-exemptions.json'),'{bad json');
  assert.throws(()=>audit({root:temp,baseRef:commit,worktree:true}));
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.writeFileSync(path.join(temp,'scripts/hardcoded-color-exemptions.json'),'[]');
  // Corrupt bindings must fail closed even with no spacing candidate in the
  // diff: classifySpacing's lazy read never runs for colour-/docs-only
  // candidates, so the audit itself has to validate the contract it hashes.
  fs.writeFileSync(path.join(temp,bindings),'{bad json');
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  // Arrays pass typeof checks yet carry no entries, and a mapping without
  // space-* foundations silently degrades every spacing report to unknown.
  fs.writeFileSync(path.join(temp,bindings),'{"foundations":{"css":[]}}');
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.writeFileSync(path.join(temp,bindings),'{"foundations":{"css":{"text":"semantic.foundations.text-14"}}}');
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  // A prefix-correct but non-existent target must not invent a real source:
  // the binding has to resolve against the DTCG generation source.
  const poisoned = JSON.parse(fs.readFileSync(path.join(root, bindings), 'utf8'));
  poisoned.foundations.css['space-typo'] = 'semantic.foundations.space-typo';
  fs.writeFileSync(path.join(temp,bindings), JSON.stringify(poisoned));
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.copyFileSync(path.join(root, bindings), path.join(temp, bindings));
  fs.rmSync(path.join(temp,dtcg));
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.copyFileSync(path.join(root, dtcg), path.join(temp, dtcg));
  // A target that exists as a key but is not a leaf dimension token — an
  // empty object or a group — never reaches generation output either.
  const leafless = JSON.parse(fs.readFileSync(path.join(root, dtcg), 'utf8'));
  leafless.semantic.foundations['space-4'] = {};
  fs.writeFileSync(path.join(temp,dtcg), JSON.stringify(leafless));
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.copyFileSync(path.join(root, dtcg), path.join(temp, dtcg));
  fs.appendFileSync(path.join(temp,file), '\nconst spacing = "gap-x-[var(--space-4)]";\n');
  const reported = cli('--base-ref',commit,'--worktree','--report','--json');
  assert.equal(reported.status,0,reported.stderr);
  const report = JSON.parse(reported.stdout);
  assert.equal(report.findings.find(f=>f.rule==='role-spacing')?.classification,'spacing-source-reference');
  assert.match(report.scriptHashes[bindings],/^[a-f0-9]{64}$/);
  assert.match(report.scriptHashes[dtcg],/^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(temp,bindings),'{bad json');
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
  fs.rmSync(path.join(temp,bindings));
  assert.equal(cli('--base-ref',commit,'--worktree','--report').status,2);
});

test('historical prose/function names are not CSS channels, gradients and shadows retain literals', () => {
  for (const source of ['ordinary pointer (#3246)', 'Registered 2026-09-06, #4001.', 'shape colors 已随 #4064 恢复',
    'color (owner-approved 2026-09-08)', 'color(surface)', 'rgb()', 'hsl()', 'color-mix(in srgb, var(--a), var(--b))']) {
    assert.deepEqual(matchBareColors(source), [], source);
  }
  for (const [source, values] of [
    ['background: linear-gradient(#1234, #fff);', ['#1234', '#fff']],
    ['box-shadow: 0 1px 2px #fff;', ['#fff']],
    ['shadow-[0_1px_2px_#123abc]', ['#123abc']],
    ['color(display-p3 1 0 .5 / .6)', ['color(display-p3 1 0 .5 / .6)']],
    ['hsl(var(--x, rgb(1,2,3)))', ['rgb(1,2,3)']],
  ]) assert.deepEqual(matchBareColors(source), values, source);
  const source = 'color: `rgb(\n1,\n2,\n3)`;';
  const result = inspectFile(renderer + 'new.tsx', source, new Set([3]), exemptions);
  assert.deepEqual([result[0].line, result[0].column], [3, 1]);
  assert.equal(result[0].literalStart.line, 1);
});

test('actual layer reporter keeps visible keycap and chart marks separate from targets and generic boxes', () => {
  const file = renderer + 'components/settings/usage/UsageTokenBars.tsx';
  for (const [source, classification] of [
    ['<kbd className="border rounded-[4px]">K</kbd>', 'registered-value'],
    ['<kbd className="border rounded-full">K</kbd>', 'registered-value-violation'],
    ['<span data-usage-mark="usage-token-bar" className="rounded-[2px]" />', 'registered-value'],
    ['<button className="usage-chart-target rounded-full" />', 'pending-target'],
    ['<span className="usage-chart-indicator rounded-[2px]" />', 'interaction-indicator'],
    ['<div className="border rounded-xl" />', 'unknown'],
    ['<button aria-label="keyboard shortcut" className="rounded-full" />', 'unknown'],
  ]) {
    const result = inspect(file, source);
    assert.equal(result[0].classification, classification, source);
    assert.equal(result[0].disposition, 'report');
  }
});

test('CI design commands feed the existing verify job and preserve Windows aggregation', (t) => {
  const workflow = matter.engines.yaml.parse(fs.readFileSync(path.join(root,'.github/workflows/ci.yml'),'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const checks = workflow.jobs['verify-checks'];
  const colors = checks.steps.find(step => step.name === 'Check added design colours');
  assert.equal(pkg.scripts['check:design-colors'], 'node scripts/hardcoded-color-audit.mjs');
  assert.equal(pkg.scripts['report:design-colors'], 'node scripts/hardcoded-color-audit.mjs --report');
  assert.equal(colors.run, 'pnpm check:design-colors --base-ref "$DESIGN_BASE_REF" --head-ref "$DESIGN_HEAD_REF"');
  assert.match(colors.env.DESIGN_BASE_REF, /github\.event\.pull_request\.base\.sha/);
  assert.match(colors.env.DESIGN_HEAD_REF, /github\.sha/);
  for (const node of [checks, colors, checks.steps.find(s=>s.name==='Check design inventory registration')]) {
    assert.equal(node['continue-on-error'], undefined);
    assert.equal(node.if, undefined);
  }
  assert.equal(checks.steps.find(s=>s.name==='Check design inventory registration').run, 'pnpm check:design-inventory');
  assert.ok(checks.steps.some(s=>s.run==='pnpm test:runner'));
  assert.ok(pkg.scripts['test:runner'].includes('scripts/__tests__/hardcoded-color-audit.test.mjs'));
  assert.equal(workflow.jobs.verify.name,'verify');
  assert.match(workflow.jobs.verify.if,/always\(\)/);
  assert.deepEqual(workflow.jobs.verify.needs,['verify-checks','linux-unit-shards']);
  const windows=workflow.jobs['windows-unit'];
  assert.equal(windows.name,'Windows unit tests');
  assert.deepEqual(windows.needs,['windows-unit-shards','windows-runner-checks']);
  assert.match(windows.if,/always\(\)/);
  for(const name of ['linux-unit-shards','windows-unit-shards']) {
    const job=workflow.jobs[name];
    const shards=job.strategy.matrix.shard;
    assert.ok(shards.length>=2);
    assert.deepEqual(shards,shards.map((_,i)=>i+1));
    assert.equal(job.strategy['fail-fast'],false);
    assert.ok(job.steps.some(s=>s.run==='pnpm run test:workspaces --tier unit'));
  }
  // Companion DB regressions run once per OS: on Linux shard 1, and on Windows
  // in the parallel one-off job instead of on a shard's critical path.
  assert.ok(workflow.jobs['linux-unit-shards'].steps.some(s=>s.name==='Run companion database regressions' && s.if==='matrix.shard == 1'));
  assert.ok(workflow.jobs['windows-runner-checks'].steps.some(s=>s.name==='Run companion database regressions' && s.if===undefined));
  const gateVars=['$WINDOWS_UNIT_SHARDS_RESULT','$WINDOWS_RUNNER_CHECKS_RESULT'];
  for(const result of ['success','failure','cancelled','skipped']) {
    for(const target of gateVars) {
      const windowsScript=gateVars.reduce((script,name)=>script.replaceAll(name,name===target?result:'success'),windows.steps[0].run);
      const run=runBash(windowsScript);
      if (!run) return t.skip('Git Bash is unavailable on this host');
      assert.equal(run.status===0,result==='success',`${target}=${result}`);
    }
  }
});

test('new off-scale radii block in Desktop renderer consumers; governed and dynamic values stay report-only', () => {
  const file = `${renderer}components/Example.tsx`;
  const blocked = source => inspect(file, source).filter(f => f.rule === 'off-scale-radius');
  for (const value of ['rounded-md', 'hover:rounded-t-md', 'rounded-2xl', 'rounded-[6px]', 'rounded-tl-[10px]', 'rounded-[0.375rem]']) {
    const [hit] = blocked(`<div className="${value}" />`);
    assert.equal(hit?.disposition, 'block', value);
    assert.match(hit.suggestion, /DESIGN §5/);
  }
  assert.equal(blocked("const s = { borderRadius: 10 };")[0]?.disposition, 'block');
  assert.equal(inspect(`${renderer}styles/x.css`, '.x { border-radius: 6px; }').filter(f => f.rule === 'off-scale-radius' && f.disposition === 'block').length, 1);
  for (const value of ['rounded', 'rounded-sm', 'rounded-lg', 'rounded-xl', 'rounded-full', 'rounded-none', 'rounded-[4px]', 'rounded-[12px]', 'rounded-[var(--r)]']) {
    assert.deepEqual(blocked(`<div className="${value}" />`), [], value);
  }
  // Declared intrinsic content geometry (DESIGN §5) is reported for review, not blocked.
  const icon = inspect(file, '{/* design: intrinsic-geometry — plugin icon mask */}\n<img className="rounded-[3px]" />')
    .filter(f => f.rule === 'off-scale-radius');
  assert.deepEqual(icon.map(f => [f.disposition, f.classification]), [['report', 'declared-intrinsic-geometry']]);
  const far = inspect(file, '// design: intrinsic-geometry\n\n\n<div className="rounded-[10px]" />').filter(f => f.rule === 'off-scale-radius');
  assert.equal(far[0].disposition, 'block');
  // Only added lines: an untouched off-scale radius on another line is existing debt.
  const result = inspectFile(file, '<div className="rounded-md" />\n<div className="rounded-xl" />', new Set([2]), exemptions, undefined, TODAY);
  assert.deepEqual(result.filter(f => f.disposition === 'block'), []);
  // Tests and fixtures are outside the blocking scope.
  assert.deepEqual(inspect(`${renderer}components/__tests__/x.test.tsx`, '<div className="rounded-md" />').filter(f => f.disposition === 'block'), []);
});

test('shorthand, !important and trailing-declaration radii are parsed value by value', () => {
  const file = `${renderer}components/Example.tsx`;
  const css = `${renderer}styles/x.css`;
  const blocked = (source, at = css) => inspect(at, source).filter(f => f.rule === 'off-scale-radius' && f.disposition === 'block');
  assert.equal(blocked('.x { border-radius: 6px !important; }').length, 1);
  assert.equal(blocked('.x { border-radius: 8px 10px; }').length, 1);
  assert.equal(blocked('.x { border-radius: 12px / 6px }').length, 1);
  assert.equal(blocked('.x { border-radius: .375rem }').length, 1);
  assert.equal(blocked('.x { border-radius: 6PX }').length, 1);
  assert.equal(blocked('<i className="rounded-[.375rem]" />', file).length, 1);
  assert.equal(blocked('<i className="rounded-[0.375REM]" />', file).length, 1);
  assert.equal(blocked("const s = { borderRadius: '6px' };", file).length, 1);
  for (const ok of ['.x { border-radius: 8px 12px !important; }', '.x { border-radius: 0 8px; }', '.x { border-radius: var(--r) 6px; }'.replace('6px', 'var(--s)'),
    '.x { border-radius: 50%; }', '.x { border-radius: calc(var(--r) - 2px); }']) {
    assert.deepEqual(blocked(ok), [], ok);
  }
});

test('a radius only blocks in a confirmed style context; prose that mentions one stays a report', () => {
  const file = `${renderer}components/Example.tsx`;
  const dispositions = source => inspect(file, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  for (const source of ['<div className="rounded-md" />', 'const c = cn("flex", on && "rounded-md");', 'const A = "flex items-center rounded-md";',
    'const s = { borderRadius: 6 };']) assert.deepEqual(dispositions(source), ['block'], source);
  for (const source of ['const help = "Use rounded-md";', "const note = 'CSS example: border-radius: 6px';", 'const h = "borderRadius: 6 is not allowed";',
    'const css = `.x{border-radius:6px}`;']) assert.deepEqual(dispositions(source), ['report'], source);
});

test('an intrinsic-geometry declaration must be a comment that gives a reason', () => {
  const file = `${renderer}components/Example.tsx`;
  const dispositions = source => inspect(file, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  assert.deepEqual(dispositions('// design: intrinsic-geometry — plugin icon mask\n<img className="rounded-[3px]" />'), ['report']);
  assert.deepEqual(dispositions('/* design: intrinsic-geometry: swatch art */\n<img className="rounded-[3px]" />'), ['report']);
  assert.deepEqual(dispositions('// design: intrinsic-geometry\n<img className="rounded-[3px]" />'), ['block']);
  assert.deepEqual(dispositions('// design: intrinsic-geometry —\n<img className="rounded-[3px]" />'), ['block']);
  assert.deepEqual(dispositions("const note = 'design: intrinsic-geometry — x';\n<img className=\"rounded-[3px]\" />"), ['block']);
});

test('multiline shorthands, multiline prose strings and quoted markers are handled lexically', () => {
  const file = `${renderer}components/Example.tsx`;
  const css = `${renderer}styles/x.css`;
  const radius = (source, at = file) => inspect(at, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  // Valid CSS may split a shorthand across lines: every value counts.
  assert.deepEqual(radius('.x {\n  border-radius: 8px\n    10px;\n}', css), ['block']);
  assert.deepEqual(radius('.x {\n  border-radius: 8px\n    12px;\n}', css), []);
  // A multiline template that merely documents a radius is prose, not a style object.
  assert.deepEqual(radius('const help = `CSS example:\nborderRadius: 6\n`;'), ['report']);
  assert.deepEqual(radius('const help = `a ${x}\nmore\nborderRadius: 6`;'), ['report']);
  assert.deepEqual(radius('const s = {\n  borderRadius: 6,\n};'), ['block']);
  assert.deepEqual(radius('const t = `${a}`;\nconst s = { borderRadius: 6 };'), ['block']);
  // A marker that only appears inside a string literal declares nothing.
  assert.deepEqual(radius("const note = '// design: intrinsic-geometry — example';\n<i className=\"rounded-[3px]\" />"), ['block']);
  assert.deepEqual(radius('const note = "/* design: intrinsic-geometry — x */";\n<i className="rounded-[3px]" />'), ['block']);
  assert.deepEqual(radius('// design: intrinsic-geometry — plugin icon mask\n<i className="rounded-[3px]" />'), ['report']);
});

test('reviewDate must be a real calendar day', () => {
  const entry = { glob: `${renderer}x.css`, reason: 'fixture', owner: 'test', matches: [{ value: '#123456', before: 'color:\\s*' }] };
  for (const reviewDate of ['9999-99-99', '2026-02-30', '2026-13-01', '2026-1-1', 'soon']) {
    assert.throws(() => validateExemptions([{ ...entry, reviewDate }]), /Invalid reviewDate/, reviewDate);
  }
  assert.doesNotThrow(() => validateExemptions([{ ...entry, reviewDate: '2028-02-29' }]));
  assert.throws(() => validateExemptions([{ ...entry, reviewDate: '2027-02-29' }]), /Invalid reviewDate/);
});

test('corner, logical and assignment radius spellings block; a multiline declaration counts when any spanned line changed', () => {
  const file = `${renderer}components/Example.tsx`;
  const css = `${renderer}styles/x.css`;
  const run = (source, at, changed) => inspectFile(at, source, changed ?? new Set(source.split('\n').map((_, i) => i + 1)), exemptions, undefined, TODAY)
    .filter(f => f.rule === 'off-scale-radius').map(f => `${f.disposition}@${f.line}`);
  assert.deepEqual(run('.x { border-top-left-radius: 6px; }', css), ['block@1']);
  assert.deepEqual(run('.x { border-start-end-radius: 10px; }', css), ['block@1']);
  assert.deepEqual(run("const s = { borderTopLeftRadius: '6px' };", file), ['block@1']);
  assert.deepEqual(run("panel.style.borderRadius = '6px';", file), ['block@1']);
  assert.deepEqual(run("el.style.setProperty('border-radius', '6px');", file), ['block@1']);
  for (const ok of ["panel.style.borderRadius = '8px';", "el.style.setProperty('border-radius', '12px');", 'if (a.borderRadius == 6) {}']) {
    assert.deepEqual(run(ok, file), [], ok);
  }
  assert.deepEqual(run('.x { border-top-left-radius: 6px }', file), ['report@1']);
  const multi = '.x {\n  border-radius: 8px\n    10px;\n}';
  assert.deepEqual(run(multi, css, new Set([3])), ['block@3']);
  assert.deepEqual(run(multi, css, new Set([1, 4])), []);
});

test('Tailwind arbitrary shorthand radii are checked item by item', () => {
  const file = `${renderer}components/Example.tsx`;
  const dispositions = value => inspect(file, `<div className="${value}" />`).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  for (const value of ['rounded-[8px_10px]', 'rounded-[6px_12px]', 'rounded-[8px_8px/6px]', 'rounded-t-[12px_10px]']) {
    assert.deepEqual(dispositions(value), ['block'], value);
  }
  for (const value of ['rounded-[8px_12px]', 'rounded-[0_8px]', 'rounded-[var(--r)_6px]'.replace('6px', 'var(--s)'), 'rounded-[50%]']) {
    assert.deepEqual(dispositions(value), [], value);
  }
});

test('quoted and bracketed static radius keys are code, not prose', () => {
  const file = `${renderer}components/Example.tsx`;
  const dispositions = source => inspect(file, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  for (const source of ["const s = { 'borderRadius': 6 };", 'const s = { "borderRadius": 6 };', "style['borderRadius'] = '6px';",
    "const s = { 'borderTopLeftRadius': 10 };"]) assert.deepEqual(dispositions(source), ['block'], source);
  for (const source of ["style['borderRadius'] = '8px';", "const s = { 'borderRadius': 12 };"]) assert.deepEqual(dispositions(source), [], source);
  // A quoted mention inside prose is still just prose.
  for (const source of ['const h = "borderRadius: 6 is bad";', "const h = 'use borderRadius: 6';"]) assert.deepEqual(dispositions(source), ['report'], source);
});

test('scientific-notation radii and multi-line class-list templates are handled', () => {
  const file = `${renderer}components/Example.tsx`;
  const css = `${renderer}styles/x.css`;
  const run = (source, at = file) => inspect(at, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  assert.deepEqual(run('.x { border-radius: 6e0px }', css), ['block']);
  assert.deepEqual(run('<i className="rounded-[6E+0px]" />'), ['block']);
  assert.deepEqual(run('.x { border-radius: 1.2e1px }', css), []);
  assert.deepEqual(run('.x { border-radius: 8e0px }', css), []);
  // A bare class list may span lines (template literal) and contain interpolations.
  assert.deepEqual(run('const classes = `flex items-center\n  rounded-md`;'), ['block']);
  assert.deepEqual(run('const classes = `flex ${x}\n  rounded-md border`;'), ['block']);
  // Prose that spans lines is still prose.
  assert.deepEqual(run('const h = `Use the\n rounded-md class`;'), ['report']);
});

test('plus-signed radii and Tailwind arbitrary properties are checked', () => {
  const file = `${renderer}components/Example.tsx`;
  const css = `${renderer}styles/x.css`;
  const run = (source, at = file) => inspect(at, source).filter(f => f.rule === 'off-scale-radius').map(f => f.disposition);
  assert.deepEqual(run('.x { border-radius: +6px }', css), ['block']);
  assert.deepEqual(run('.x { border-radius: +.375rem }', css), ['block']);
  assert.deepEqual(run('<i className="rounded-[+6px]" />'), ['block']);
  assert.deepEqual(run('.x { border-radius: +8px }', css), []);
  assert.deepEqual(run('<div className="[border-radius:6px]" />'), ['block']);
  assert.deepEqual(run('<div className={cn("flex", "[border-top-left-radius:10px]")} />'), ['block']);
  assert.deepEqual(run('const A = "flex [border-radius:6px]";'), ['block']);
  assert.deepEqual(run('<div className="[border-radius:8px]" />'), []);
  // The hyphenated form inside prose / embedded CSS strings stays a report.
  assert.deepEqual(run('const h = "CSS example: border-radius: 6px";'), ['report']);
});
// P1 regression: skipped JSX regions must still collect isolated quoted link labels.
test('quoted Markdown labels inside skipped JSX tags and expressions stay excluded', () => {
  for (const source of [
    'const view = <p title="[#4022](pr.md)" />;',
    'const view = <p>{"[#4022](pr.md)"}</p>;',
  ]) {
    assert.deepEqual(matchBareColors(source), [], source);
    assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
  }
  const executable = `const view = <p>[{(node.style.color = '#fff', 'copy')}](help.md)</p>;`;
  assert.deepEqual(matchBareColors(executable), ['#fff']);
  assert.equal(inspect(`${renderer}components/Example.tsx`, executable).find(hit => hit.rule === 'bare-color')?.disposition, 'block');
});

// P1 regression: CSS content strings must not pair Markdown brackets across declarations.
test('stylesheet declarations cannot be swallowed by Markdown label exemptions', () => {
  const source = 'sheet.replaceSync(`p::before { content: "["; color: #fff; } p::after { content: "](help.md)"; }`);';
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// P1 regression: a declaration longer than 64 KiB retains its color-bearing prefix.
test('long style declarations retain color context beyond the former 64 KiB cutoff', () => {
  const hex = 'background: linear-gradient(' + 'transparent 0%, '.repeat(5000) + '#fff);';
  const numeric = 'boxShadow: 0 0 0 ' + 'transparent 0%, '.repeat(5000) + 'rgba(1, 2, 3, .5);';
  assert.deepEqual(matchBareColors(hex), ['#fff']);
  assert.deepEqual(matchBareColors(numeric), ['rgba(1, 2, 3, .5)']);
  for (const source of [hex, numeric]) {
    const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
    assert.equal(finding?.disposition, 'block');
  }
});

// Test value
// - Production entry and observable result: serialized HTML labels cannot hide CSS literals in another attribute.
// - Bug basis: PR #8543 review; Markdown bracket pairing crossed HTML attribute boundaries.
// - Existing coverage gap: stylesheet-template isolation did not cover HTML embedded in a source string.
// - Minimal failure input: title opens a bracket, style contains #fff, and data-note closes a link label.
// - Tier: unit; matcher and added-line audit run against an in-memory renderer source line.
test('embedded HTML attributes cannot form cross-attribute Markdown labels', () => {
  const source = `element.innerHTML = '<p title="[" style="color: #fff" data-note="](help.md)">copy</p>';`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry and observable result: Markdown text after nested child tags remains part of the parent JSX text stream.
// - Bug basis: PR #8543 review; scanning stopped after self-closing and closing child tags.
// - Existing coverage gap: direct JSX text and quoted-tag links were covered, but sibling positions after child tags were not.
// - Minimal failure input: one PR label immediately after either <span /> or </span>.
// - Tier: unit; matcher and added-line audit run against in-memory TSX.
test('JSX text scanning resumes after self-closing and closing sibling tags', () => {
  for (const source of [
    'const view = <p><span />[#4022](pr.md)</p>;',
    'const view = <p><span></span>[#4022](pr.md)</p>;',
  ]) {
    assert.deepEqual(matchBareColors(source), [], source);
    assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
  }
});

// Test value
// - Production entry and observable result: raw JSX attributes close on their literal quote, not JavaScript escape rules.
// - Bug basis: PR #8543 review; a backslash before an attribute quote swallowed the next attribute.
// - Existing coverage gap: JSX string collection was covered without raw backslashes before attribute delimiters.
// - Minimal failure input: a title ending in a literal backslash followed by an aria-label PR link.
// - Tier: unit; matcher and added-line audit run against valid in-memory TSX.
test('backslashes do not escape quotes in raw JSX attributes', () => {
  const source = String.raw`const view = <p title="C:\" aria-label="[#4022](pr.md)" />;`;
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry and observable result: angle-bracket Markdown destinations do not balance URL parentheses.
// - Bug basis: PR #8543 review; a parenthesis inside <...> was mistaken for a nested destination delimiter.
// - Existing coverage gap: quoted titles and ordinary destinations were covered, but angle-bracket URLs were not.
// - Minimal failure input: one PR label with an unmatched open parenthesis inside an angle destination.
// - Tier: unit; matcher and added-line audit run against an in-memory source string.
test('Markdown angle-bracket destinations allow unmatched URL parentheses', () => {
  const source = 'const label = "[#4022](<fix(draft.md>)";';
  assert.deepEqual(matchBareColors(source), []);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), []);
});

// Test value
// - Production entry and observable result: HTML tag and attribute probes stay inside one source-string range.
// - Bug basis: PR #8543 review; a partial tag in one JS string was closed using a later string's source.
// - Existing coverage gap: full embedded tags were covered, but a tag split across independent JS literals was not.
// - Minimal failure input: first literal opens an attribute bracket, a CSS assignment follows, and another literal closes it.
// - Tier: unit; matcher and added-line audit run against one in-memory renderer source line.
test('HTML tag probing cannot cross independent JavaScript string ranges', () => {
  const source = `const a = '<p title="['; const style = { color: '#fff' }; const b = '](help.md)">';`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry and observable result: JSX text recovery skips a complete expression, including child elements.
// - Bug basis: PR #8543 review; JSX depth alone treated code after a child tag inside `{...}` as prose.
// - Existing coverage gap: direct JSX expression and sibling child text were covered separately, not together.
// - Minimal failure input: a child JSX tag appears inside a conditional expression with separated bracket strings.
// - Tier: unit; matcher and added-line audit run against in-memory TSX.
test('JSX sibling scanning preserves the enclosing conditional expression', () => {
  const source = `const view = <p>{ok ? <i /> : render('[', node.style.color = '#fff', '](help.md)')}</p>;`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry and observable result: malformed target pre-scanning stays linear without producing link-label exemptions.
// - Bug basis: PR #8543 review; each unclosed `](` destination used to rescan the remaining string.
// - Existing coverage gap: unmatched brackets were tested, but many unmatched destinations had no work bound.
// - Minimal failure input: 20,000 `[x](` prefixes in one source string, with no destination closer.
// - Tier: unit/performance guard; an elapsed-time ceiling distinguishes linear scanning from the reviewed multi-second path.
test('many unclosed Markdown destinations are scanned in bounded time', () => {
  const source = 'const label = "' + '[x]('.repeat(20_000) + '";';
  const started = performance.now();
  assert.deepEqual(matchBareColors(source), []);
  assert.ok(performance.now() - started < 1500, '80 KiB of unclosed destinations should scan in under 1.5 seconds');
});

// Test value
// - Production entry: JSX regex literals cannot end the surrounding expression early.
// - Bug basis: PR #8543 review; a `}` inside `/[}]/` exposed executable call arguments to Markdown scanning.
// - Existing gap: JSX expression regressions covered strings and nested tags, but not regex character classes.
// - Minimal failure input: regex test followed by separated bracket arguments around a style assignment.
// - Tier: unit; verifies matcher and added-line audit both retain the blocking HEX finding.
test('a brace in a regex character class does not close a JSX expression', () => {
  const source = `const view = <p>{/[}]/.test(value) ? render('[', node.style.color = '#fff', '](help.md)') : null}</p>;`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry: JSX child text nested in a JavaScript expression keeps Markdown PR-label exclusions.
// - Bug basis: PR #8543 review; skipping the expression lost its nested JSX prose.
// - Existing gap: labels were covered in direct children, not children under `&&`/conditional expressions.
// - Minimal failure input: `<span>[#4022](pr.md)</span>` inside a JSX expression.
// - Tier: unit; verifies matcher and added-line inspector.
test('Markdown labels in JSX children inside expressions remain excluded', () => {
  const source = 'const view = <p>{ok && <span>[#4022](pr.md)</span>}</p>;';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

// Test value
// - Production entry: a malformed outer destination cannot hide a later valid PR link label.
// - Bug basis: PR #8543 review; exhausting the shared scan budget returned before recording nested valid links.
// - Existing gap: the long malformed-target test had no valid Markdown link after the malformed prefix.
// - Minimal failure input: `[x](` immediately followed by a valid `[#4022](pr.md)`.
// - Tier: unit; verifies matcher and added-line inspector.
test('a valid link inside a malformed destination keeps its label exclusion', () => {
  const source = 'const label = "[x]( [#4022](pr.md)";';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

// Test value
// - Production entry: JSX destination expressions cannot join separate call arguments into a label exemption.
// - Bug basis: PR #8543 review; nested destination scanning crossed `{...}` and paired JavaScript strings.
// - Existing gap: JSX text labels were covered, but executable expressions inside destinations were not.
// - Minimal input: one Markdown-like destination wrapping a call with bracket strings around a style assignment.
// - Tier: unit; matcher and added-line inspector must retain the blocking HEX finding.
test('Markdown destination scanning stops at JSX expression boundaries', () => {
  const source = `const view = <p>[copy]({render('[',node.style.color='#fff','](help.md)')})</p>;`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry: the outer template literal boundary survives templates nested in `${...}`.
// - Bug basis: PR #8543 review; an inner backtick was mistaken for the enclosing template terminator.
// - Existing gap: simple templates and interpolations were covered separately, not nested templates in expressions.
// - Minimal input: inner `render(`x`, ...)` string arguments around a style assignment.
// - Tier: unit; matcher and added-line inspector must retain the blocking HEX finding.
test('nested templates cannot create Markdown exemptions across interpolation code', () => {
  const tick = String.fromCharCode(96);
  const source = 'const label = ' + tick + 'before ${render(' + tick + 'x' + tick + ", '[', node.style.color = '#fff', '](help.md)')}" + tick + ';';
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry: a call-style JavaScript source line is never treated as a whole Markdown document.
// - Bug basis: PR #8543 review; the raw-text heuristic joined independent call arguments.
// - Existing gap: declaration syntax was excluded from raw text, but a no-semicolon call expression was not.
// - Minimal input: console.log with bracket strings surrounding a DOM style assignment.
// - Tier: unit; matcher and added-line inspector must retain the blocking HEX finding.
test('call-style scripts cannot receive whole-source Markdown exemptions', () => {
  const source = `console.log('[', document.body.style.setProperty('color', '#fff'), '](help.md)')`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry: nested comparison syntax does not recursively probe the same suffix as a JSX element.
// - Bug basis: PR #8543 review; a 376-byte nested comparison caused exponential JSX/tag probing.
// - Existing gap: the flat `a<b;` perf guard did not exercise nested call/object expressions.
// - Minimal input: twenty levels of `a<b + f({child: ...})` ending in zero.
// - Tier: bounded-time regression over the production matcher.
test('nested comparisons do not recursively probe JSX suffixes', () => {
  let expression = '0';
  for (let level = 0; level < 20; level++) expression = `a<b + f({child: ${expression}})`;
  const started = performance.now();
  assert.deepEqual(findBareColors(`const nested = ${expression};`), []);
  assert.ok(performance.now() - started < 1500, 'nested comparison probes should stay bounded');
});



// Test value
// - Production entry: inline script text remains in JavaScript lexical mode.
// - Bug basis: PR #8543 review; labels in separate JS strings hid a HEX assignment.
// - Existing coverage gap: embedded HTML was tested, but executable <script> bodies were scanned as prose.
// - Minimal input: '[' and '](...)' strings around a DOM color assignment.
// - Tier: unit; both the matcher and added-line inspector must retain the finding.
test('inline script bodies keep JavaScript string boundaries', () => {
  const source = `<script>const prefix = '['; document.body.style.color = '#fff'; const suffix = '](help.md)';</script>`;
  assert.deepEqual(matchBareColors(source), ['#fff']);
  const finding = inspect(`${renderer}index.html`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#fff');
  assert.equal(finding?.disposition, 'block');
});

// Test value
// - Production entry: Markdown labels continue across safe inline formatting tags.
// - Bug basis: PR #8543 review; any tag boundary discarded an open PR-link label.
// - Existing coverage gap: attribute boundaries were tested, but attribute-free emphasis tags were not.
// - Minimal input: a PR number split by <em> inside an ordinary renderer string.
// - Tier: unit; matcher and added-line inspector both preserve the PR-number exclusion.
test('Markdown PR labels span attribute-free inline formatting tags', () => {
  const source = 'const label = "[#4022 <em>fix</em>](pr.md)";';
  assert.deepEqual(matchBareColors(source), [], source);
  assert.deepEqual(inspect(`${renderer}components/Example.tsx`, source), [], source);
});

// Test value
// - Production entry: attributes on inline tags cannot join surrounding Markdown label ranges.
// - Bug basis: PR #8543 review; link-state retention must not hide style text in HTML attributes.
// - Existing coverage gap: safe formatting tags had no paired attribute-bearing security case.
// - Minimal input: an attributed <em> in a PR label with a HEX style value.
// - Tier: unit; the HEX must still be reported.
test('inline formatting tag attributes break Markdown label exclusions', () => {
  const source = 'const label = "[#4022 <em title=\\"color: #fff\\">fix</em>](pr.md)";';
  assert.deepEqual(matchBareColors(source), ['#4022', '#fff']);
  const hits = inspect(`${renderer}components/Example.tsx`, source).filter(hit => hit.rule === 'bare-color');
  assert.ok(hits.some(hit => hit.value === '#fff' && hit.disposition === 'block'));
});

// Test value
// - Production entry: repeated JSX sibling probes stay linear on unmatched child parentheses.
// - Bug basis: PR #8543 review; generic-arrow disambiguation rescanned the suffix per JSX element.
// - Existing coverage gap: comparison stress covered tag probes, but not '<p>(</p>' siblings.
// - Minimal input: 12,000 legal JSX array items whose child starts with an unmatched parenthesis.
// - Tier: bounded-time unit performance guard.
test('JSX siblings with unmatched parenthesized text avoid quadratic generic-arrow probes', () => {
  const source = 'const views = [' + '<p>(</p>,'.repeat(12_000) + '];';
  const started = performance.now();
  assert.deepEqual(matchBareColors(source), []);
  assert.ok(performance.now() - started < 1500, '108 KiB of JSX siblings should scan in under 1.5 seconds');
});


// Test value
// - Production entry: unquoted PR markers alone can establish the raw Markdown exclusion.
// - Bug basis: PR #8543 review; the original source slice counted a marker inside a masked JS string.
// - Existing coverage gap: raw Markdown links in mixed code had no computed-call false-positive case.
// - Minimal input: a computed call-shaped range wrapping a style assignment and string arguments.
// - Tier: unit; matcher and added-line inspector must retain the renderer HEX block.
test('masked JavaScript strings cannot supply PR markers for raw Markdown exclusions', () => {
  const source = `handlers[(node.style.color = '#123', 'done')](result);`;
  assert.deepEqual(matchBareColors(source), ['#123']);
  const finding = inspect(`${renderer}components/Example.tsx`, source).find(hit => hit.rule === 'bare-color');
  assert.equal(finding?.value, '#123');
  assert.equal(finding?.disposition, 'block');
});
