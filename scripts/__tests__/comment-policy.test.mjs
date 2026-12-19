import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  findDisallowedComments,
  isCommentCheckedFile,
  stripOrdinaryComments,
  walkCommentCheckedFiles,
} from '../shared/comment-policy.mjs';

test('isCommentCheckedFile enforces first-party scope and skips frozen/vendor paths', () => {
  assert.equal(isCommentCheckedFile('apps/desktop/src/main/index.ts'), true);
  assert.equal(isCommentCheckedFile('apps/desktop/src/main/__tests__/foo.test.ts'), true);
  assert.equal(isCommentCheckedFile('packages/plugin-protocol/src/index.ts'), true);
  assert.equal(isCommentCheckedFile('apps/desktop/native/agent-island/main.swift'), true);
  assert.equal(isCommentCheckedFile('packages/agent-net-core/src/lib.rs'), true);
  assert.equal(isCommentCheckedFile('apps/mobile/modules/foo/Bar.kt'), true);
  assert.equal(isCommentCheckedFile('scripts/export-token-usage.py'), true);
  assert.equal(isCommentCheckedFile('scripts/dev.sh'), true);

  assert.equal(isCommentCheckedFile('apps/desktop/drizzle/0000_init.sql'), false);
  assert.equal(isCommentCheckedFile('apps/desktop/drizzle/scripts/0001_migrate.ts'), false);
  assert.equal(isCommentCheckedFile('packages/opencli-vendor/src/a.ts'), false);
  assert.equal(isCommentCheckedFile('packages/browser-control-runtime/src/_generated/a.ts'), false);
  assert.equal(isCommentCheckedFile('apps/desktop/resources/foo.js'), false);
  assert.equal(isCommentCheckedFile('apps/pi-bin/win32-x64/examples/extensions/example.ts'), false);
  assert.equal(isCommentCheckedFile('apps/desktop/src/shared/types.d.ts'), false);
});

test('Pi installs and update caches stay out of comment checks and stripping without hiding first-party files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = '/* upstream style */\nbody { color: red }\n';
  const generated = [
    'apps/pi-bin/win32-arm64/export-html/template.css',
    'tools/pi/updates/1.9.1/darwin-arm64/export-html/template.css',
  ];
  const checked = ['apps/pi-bin-extra/style.css', 'tools/pi/theme/style.css', 'tools/pi/updates-extra/style.css'];
  for (const rel of [...generated, ...checked]) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, source);
  }

  assert.deepEqual(walkCommentCheckedFiles(root), checked);
  for (const rel of generated) {
    assert.equal(isCommentCheckedFile(rel.replaceAll('/', '\\')), false);
    assert.deepEqual(stripOrdinaryComments(rel, source), { changed: false, output: source, removedCount: 0 });
  }
  for (const rel of checked) {
    assert.equal(stripOrdinaryComments(rel, source).removedCount, 1);
  }
});

test('JS/TS strips ordinary and biome-ignore comments while preserving directives, strings, regexes, and JSX', () => {
  const src = [
    '#!/usr/bin/env node',
    '// @vitest-environment jsdom',
    '/** file docblock */',
    '// biome-ignore lint/suspicious/noExplicitAny: dead directive',
    '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
    'export function demo(x: any) {',
    '  const url = "https://example.com//not-comment/*nope*/";',
    '  const re = /https?:\\/\\/foo\\/*bar/g; // trailing note',
    '  // memo-ignore-prop: children',
    '  // reset-modules: isolate singleton state',
    '  // real-wait: wait for child process exit',
    '  // symlink-platform-skip: Windows cannot represent non-UTF-8 link target bytes.',
    '  return/*fuse*/x;',
    '}',
    'export const ui = (',
    '  <div>',
    '    {/* ordinary jsx comment */}',
    '    {/* design: intrinsic-geometry — plugin icon mask */}',
    '    <span>{/* inline jsx */}ok</span>',
    '  </div>',
    ');',
    '',
  ].join('\n');

  const { changed, output } = stripOrdinaryComments('apps/desktop/src/renderer/Demo.tsx', src);
  assert.equal(changed, true);
  assert.equal(findDisallowedComments('apps/desktop/src/renderer/Demo.tsx', output).length, 0);
  assert.match(output, /^#!\/usr\/bin\/env node/m);
  assert.match(output, /@vitest-environment jsdom/);
  assert.match(output, /eslint-disable-next-line/);
  assert.match(output, /memo-ignore-prop: children/);
  assert.match(output, /reset-modules: isolate singleton state/);
  assert.match(output, /real-wait: wait for child process exit/);
  assert.match(output, /symlink-platform-skip:/);
  assert.match(output, /design: intrinsic-geometry/);
  assert.match(output, /https:\/\/example\.com\/\/not-comment\/\*nope\*\//);
  assert.match(output, /return x;/);
  assert.match(output, /<span>ok<\/span>/);
  assert.doesNotMatch(output, /file docblock|biome-ignore|trailing note|ordinary jsx|inline jsx/);
});

test('JS/TS preserves ASI newline when removing multiline inline block comment', () => {
  const src = 'export function f() {\n  return /* multi\nline */ 1;\n}\n';
  const { output } = stripOrdinaryComments('apps/desktop/src/a.ts', src);
  assert.equal(output, 'export function f() {\n  return\n 1;\n}\n');
});

test('CSS strips ordinary and biome-ignore comments but keeps url() and generated header', () => {
  const src = [
    '/* GENERATED by Terrazzo 2.7.1 — edit packages/design-tokens/src only. */',
    '/* biome-ignore lint/suspicious/noUnknownAtRules: Tailwind */',
    '/* ordinary css note */',
    '.a { background: url(https://example.com/a.png); color: red; /* inline */ }',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('apps/desktop/src/renderer/styles/a.css', src);
  assert.equal(findDisallowedComments('apps/desktop/src/renderer/styles/a.css', output).length, 0);
  assert.match(output, /GENERATED by Terrazzo/);
  assert.match(output, /url\(https:\/\/example\.com\/a\.png\)/);
  assert.doesNotMatch(output, /biome-ignore|ordinary css|inline/);
});

test('Swift preserves swift-tools-version, raw strings, and interpolation while stripping nested comments', () => {
  const src = [
    '// swift-tools-version: 5.9',
    '/// doc comment',
    '/* outer /* nested */ still comment */',
    'let s = #"https://a.b // not comment"#',
    'let t = "value \\(1 /* inner */ + 2)" // trailing',
    'static let shareStrings: [String: [String: String]] = [',
    '/* LOCALIZED_STRINGS */',
    ']',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('packages/remote-credentials-native/Package.swift', src);
  assert.equal(findDisallowedComments('packages/remote-credentials-native/Package.swift', output).length, 0);
  assert.match(output, /swift-tools-version: 5\.9/);
  assert.match(output, /#"https:\/\/a\.b \/\/ not comment"#/);
  assert.match(output, /let t = "value \\\(1 \+ 2\)"/);
  assert.match(output, /\/\* LOCALIZED_STRINGS \*\//);
  assert.doesNotMatch(output, /doc comment|nested|trailing|inner/);
});

test('Rust preserves raw strings, lifetimes, and copyright while stripping nested comments and doc comments', () => {
  const src = [
    '// Copyright (c) 2026 Example',
    '/// doc line',
    '/* outer /* inner */ end */',
    "fn f<'a>(x: &'a str) -> &'static str {",
    '    let s = r#"// not comment /* no */"#; // real comment',
    '    s',
    '}',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('packages/agent-net-core/src/lib.rs', src);
  assert.equal(findDisallowedComments('packages/agent-net-core/src/lib.rs', output).length, 0);
  assert.match(output, /Copyright \(c\) 2026 Example/);
  assert.match(output, /r#"\/\/ not comment \/\* no \*\/"#;/);
  assert.doesNotMatch(output, /doc line|inner|real comment/);
});

test('Kotlin preserves raw triple strings and interpolation while stripping nested comments', () => {
  const src = [
    '/** kdoc */',
    '/* a /* b */ c */',
    'val raw = """https://x.y // keep"""',
    'val msg = "n=${1 /* drop */ + 2}" // tail',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('apps/mobile/modules/a/Foo.kt', src);
  assert.equal(findDisallowedComments('apps/mobile/modules/a/Foo.kt', output).length, 0);
  assert.match(output, /"""https:\/\/x\.y \/\/ keep"""/);
  assert.match(output, /val msg = "n=\$\{1 \+ 2\}"/);
  assert.doesNotMatch(output, /kdoc|drop|tail/);
});

test('Python preserves shebang, coding, noqa, type:ignore, and docstrings while stripping # comments', () => {
  const src = [
    '#!/usr/bin/env python3',
    '# -*- coding: utf-8 -*-',
    '"""Runtime CLI description used by __doc__."""',
    '# regular comment',
    'x = "http://example.com/#frag"  # inline comment',
    'y = 1  # type: ignore[assignment]',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('scripts/demo.py', src);
  assert.equal(findDisallowedComments('scripts/demo.py', output).length, 0);
  assert.match(output, /^#!\/usr\/bin\/env python3/m);
  assert.match(output, /coding: utf-8/);
  assert.match(output, /Runtime CLI description used by __doc__/);
  assert.match(output, /http:\/\/example\.com\/#frag/);
  assert.match(output, /type: ignore/);
  assert.doesNotMatch(output, /regular comment|inline comment/);
});

test('Shell preserves shebang, shellcheck, heredoc, and ${#var} while stripping ordinary comments', () => {
  const src = [
    '#!/usr/bin/env bash',
    '# shellcheck disable=SC2034',
    '# ordinary comment',
    'LEN=${#HOME} # trailing comment',
    'cat <<\'EOF\'',
    '# keep inside heredoc',
    'EOF',
    '',
  ].join('\n');
  const { output } = stripOrdinaryComments('scripts/demo.sh', src);
  assert.equal(findDisallowedComments('scripts/demo.sh', output).length, 0);
  assert.match(output, /^#!\/usr\/bin\/env bash/m);
  assert.match(output, /shellcheck disable=SC2034/);
  assert.match(output, /LEN=\$\{#HOME\}/);
  assert.match(output, /# keep inside heredoc/);
  assert.doesNotMatch(output, /ordinary comment|trailing comment/);
});

test('stripOrdinaryComments preserves multiline literals, blank lines, and trailing spaces verbatim', () => {
  const jsSrc = [
    '// leading comment',
    '',
    'export const template = `first',
    '',
    '',
    'with trailing spaces   ',
    'last`;',
    '',
    'const x = /* BEGIN TRANSFORM */ 1 /* END TRANSFORM */;',
    'const y = /* BEGIN RTC */ 2 /* END RTC */;',
    'const z = /* BEGIN NETWORK_STATS */ 3 /* END NETWORK_STATS */;',
    '',
  ].join('\n');
  const jsRes = stripOrdinaryComments('packages/maker-shared/src/remote-desktop/viewerRuntime.js', jsSrc);
  assert.equal(findDisallowedComments('packages/maker-shared/src/remote-desktop/viewerRuntime.js', jsRes.output).length, 0);
  assert.ok(jsRes.output.includes('`first\n\n\nwith trailing spaces   \nlast`'));
  assert.ok(jsRes.output.includes('/* BEGIN TRANSFORM */'));
  assert.ok(jsRes.output.includes('/* END TRANSFORM */'));
  assert.ok(jsRes.output.includes('/* BEGIN RTC */'));
  assert.ok(jsRes.output.includes('/* END NETWORK_STATS */'));

  const pySrc = '# remove\nTEXT = """a\n\n\nb   \n"""\n';
  const pyRes = stripOrdinaryComments('scripts/sample.py', pySrc);
  assert.equal(pyRes.output, 'TEXT = """a\n\n\nb   \n"""\n');

  const rsSrc = '// remove\nconst RAW: &str = r#"\n\n\ntrailing   \n"#;\n';
  const rsRes = stripOrdinaryComments('packages/agent-net-core/src/sample.rs', rsSrc);
  assert.equal(rsRes.output, 'const RAW: &str = r#"\n\n\ntrailing   \n"#;\n');

  const shSrc = "#!/usr/bin/env bash\n# remove\ncat <<'EOF'\nline1\n\n\nline2   \nEOF\n";
  const shRes = stripOrdinaryComments('scripts/sample.sh', shSrc);
  assert.equal(shRes.output, "#!/usr/bin/env bash\ncat <<'EOF'\nline1\n\n\nline2   \nEOF\n");
});
