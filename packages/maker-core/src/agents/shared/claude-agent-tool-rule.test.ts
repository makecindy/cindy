import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { parseClaudeAgentToolRule } from './claude-agent-tool-rule.js';
import { deviceHostedSubagentAllows } from './device-hosted.js';

function agent(...fields: string[]): string {
  return ['---', 'name: reviewer', 'description: Reviews code', ...fields, '---', 'Body', ''].join('\n');
}

function ruleOf(markdown: string) {
  const parsed = parseClaudeAgentToolRule(markdown);
  expect(parsed?.name).toBe('reviewer');
  return parsed?.rule;
}

describe('parseClaudeAgentToolRule', () => {
  it.each<[string, string[]]>([
    ['a comma-separated string', ['FIELD: Write, Edit']],
    ['no space after the comma', ['FIELD: Write,Edit']],
    ['spaces only', ['FIELD: Write Edit']],
    ['a quoted string', ['FIELD: "Write, Edit"']],
    ['a trailing comment', ['FIELD: Write, Edit # note']],
    ['a string continued on the next line', ['FIELD: Write,', '  Edit']],
    ['a folded string', ['FIELD: >-', '  Write,', '  Edit']],
    ['a literal string', ['FIELD: |', '  Write', '  Edit']],
    ['a one-line list', ['FIELD: [Write, Edit]']],
    ['a quoted one-line list', ['FIELD: ["Write", \'Edit\']']],
    ['a one-line list over several lines', ['FIELD: [', '  Write,', '  Edit,', ']']],
    ['a list', ['FIELD:', '  - Write', '  - Edit']],
    ['a list without indentation', ['FIELD:', '- Write', '- Edit']],
    ['a list with quotes, comments and blank lines', ['FIELD: # why', '', '  - "Write" # a', '  # b', "  - 'Edit'"]],
    ['a list item holding two names', ['FIELD:', '  - Write, Edit']],
    ['a list with an empty item', ['FIELD:', '  - Write', '  -', '  - Edit']],
    ['a list indented with tabs', ['FIELD:', '\t- Write', '\t- Edit']],
    ['a repeated field, using the last one', ['FIELD: Read', 'FIELD: Write, Edit']],
    ['a quoted field name', ['"FIELD": [Write, Edit]']],
    ['a space before the colon', ['FIELD : Write, Edit']],
    ['no space after the colon', ['FIELD:Write,Edit']],
    ['a one-line list right after the colon', ['FIELD:[Write, Edit]']],
    ['quotes around each name', ['FIELD: "Write", "Edit"']],
    ['quotes around a later name', ['FIELD: Write, "Edit"']],
    ['single quotes around a later name', ["FIELD: Write, 'Edit'"]],
    ['an alias', ['shared: &shared [Write, Edit]', 'FIELD: *shared']],
    ['a merged mapping', ['shared: &shared { FIELD: [Write, Edit] }', '<<: *shared']],
  ])('reads both limits from %s', (_label, lines) => {
    for (const field of ['tools', 'disallowedTools']) {
      const markdown = agent(...lines.map((line) => line.replaceAll('FIELD', field)));
      for (const text of [markdown, markdown.replaceAll('\n', '\r\n'), `\uFEFF${markdown}`]) {
        expect(ruleOf(text)).toEqual({ [field]: ['Write', 'Edit'] });
      }
    }
  });

  it('keeps commas, spaces and nested parentheses inside a command scope', () => {
    expect(ruleOf(agent('tools:', '  - Read, Bash(git diff:*)', '  - Bash(echo (a, b))', 'disallowedTools:', '  - Bash(git push, x)', '  - mcp__my-server__*')))
      .toEqual({ tools: ['Read', 'Bash(git diff:*)', 'Bash(echo (a, b))'], disallowedTools: ['Bash(git push, x)', 'mcp__my-server__*'] });
  });

  it.each([
    ['Write, "Bash(git push, x)"', ['Write', 'Bash(git push, x)']],
    ['Bash(git push origin a/b@v1.2+x~1, --k=v:*), Write', ['Bash(git push origin a/b@v1.2+x~1, --k=v:*)', 'Write']],
    ['Bash(git status) Read', ['Bash(git status)', 'Read']],
    ['Bash(npm run build:*), Bash(npm test), mcp__my-server__*', ['Bash(npm run build:*)', 'Bash(npm test)', 'mcp__my-server__*']],
    ["Bash(printf 'Write, Read, Edit')", ["Bash(printf 'Write, Read, Edit')"]],
    ['Read Write Bash(echo $(git log, x))', ['Read', 'Write', 'Bash(echo $(git log, x))']],
    ['Bash(git commit -m "x")', ['Bash(git commit -m "x")']],
    ['Bash(npm run a && npm run b > out.txt)', ['Bash(npm run a && npm run b > out.txt)']],
    ['Write, Bash(git commit -m "$(date)")', ['Write', 'Bash(git commit -m "$(date)")']],
  ])('separates entries around parentheses in %s', (value, entries) => {
    for (const field of ['tools', 'disallowedTools']) {
      expect(ruleOf(agent(`${field}: ${value}`))).toEqual({ [field]: entries });
      expect(ruleOf(agent(`${field}:`, `  - ${value}`))).toEqual({ [field]: entries });
    }
  });

  it('returns exactly the written entries when each scope can only end in one place', () => {
    const words = fc.array(fc.constantFrom('git', 'Write', 'Read', ',', ' ', '"', "'", ':*', '-m', '(x)', '((y))'), { maxLength: 8 });
    const scope = words.map((parts) => parts.join('')).filter((text) => !/\)["']?[\s,]/.test(text));
    const entry = fc.oneof(
      fc.constantFrom('Read', 'Write', '*', 'mcp__server__tool-a'),
      scope.map((text) => `Bash(${text})`),
    );
    fc.assert(fc.property(fc.uniqueArray(entry, { minLength: 1, maxLength: 5 }), (entries) => {
      const plain = !entries.some((text) => /["']|\(.*\(/.test(text));
      for (const field of ['tools', 'disallowedTools']) {
        expect(ruleOf(agent(`${field}:`, ...entries.map((text) => `  - ${JSON.stringify(text)}`)))).toEqual({ [field]: entries });
        const inline = ruleOf(agent(`${field}: |-`, `  ${entries.join(', ')}`));
        if (plain || !inline?.unreadable) expect(inline).toEqual({ [field]: entries });
      }
    }));
  });

  it.each<[string, string[], string[]]>([
    ['Bash(printf "\\") Bash Read(\\"")', [], ['Bash(printf "\\") Bash Read(\\"")']],
    ['Bash(echo hello # ) Bash Read()', [], ['Bash(echo hello # ) Bash Read()']],
    ['Bash(printf \\), Bash, f\\()', [], ['Bash(printf \\), Bash, f\\()']],
    ['Bash(cat <<EOF\n) Bash Read(\nEOF\n)', [], ['Bash(cat <<EOF\n) Bash Read(\nEOF\n)']],
    ["Bash(printf ') Bash (')", [], ["Bash(printf ') Bash (')"]],
    ['Read, Bash(printf "a, b"), Write', ['Read'], []],
    ["Bash(printf ')'), Write(x)", [], ["Bash(printf ')'), Write(x)"]],
    ['Bash(echo $(git log, x) done), Write', [], []],
    ['Bash(echo "$(printf ") Bash Read(")")', [], ['Bash(echo "$(printf ") Bash Read(")")']],
    ['Bash(python -c "print(1) or print(2)")', [], ['Bash(python -c "print(1) or print(2)")']],
    ["Read, Glob, Bash(echo it's), Bash", ['Read', 'Glob'], []],
    ['Read Bash(echo `x`), Bash, Write(a)', ['Read'], ['Bash(echo `x`), Bash, Write(a)']],
    ['Read, Bash(git push', ['Read'], []],
  ])('allows nothing out of the unclear part of %s', (value, before, rest) => {
    for (const lines of [[`  - ${JSON.stringify(value)}`], ['  - |-', ...value.split('\n').map((line) => `    ${line}`)]]) {
      expect(ruleOf(agent('tools:', ...lines))).toEqual({ tools: [...before, ...rest], unreadable: ['tools'] });
    }
  });

  it('never allows a tool that is only named inside a command', () => {
    const text = fc.array(fc.constantFrom(' Bash ', ', Bash, ', ' Read ', '), ', ') ', ')', ' (', ', f(', 'x', '"', "'", '$(', '`', '\\', '\n'), { maxLength: 10 })
      .map((pieces) => pieces.join(''));
    const quoted = text.map((value) => value.replace(/["\\]/g, ''));
    const command = fc.oneof(
      quoted.map((value) => `echo "$(printf "${value}")"`),
      fc.tuple(quoted, quoted).map(([outer, inner]) => `echo "${outer}$(printf "${inner}$(printf "${outer}")")"`),
      quoted.map((value) => `echo "\`printf "${value}"\`"`),
      fc.tuple(fc.constantFrom('', 'x', 'git log, a:* '), fc.constantFrom(...'"\'`$\\#<>;&|!?[]{}(%^\n'), text)
        .map(([before, symbol, rest]) => `${before}${symbol}${rest}`),
    );
    fc.assert(fc.property(command, fc.constantFrom('', 'Glob, '), fc.constantFrom('', ', Glob', ' Glob'), (scope, before, after) => {
      const value = `${before}Bash(${scope})${after}`;
      const tools = ruleOf(agent('tools:', `  - ${JSON.stringify(value)}`))?.tools ?? [];
      expect(tools.filter((tool) => tool !== 'Glob' && !tool.startsWith('Bash('))).toEqual([]);
    }), { numRuns: 2_000 });
  });

  it('denies every written entry whatever its command contains', () => {
    const text = fc.array(fc.constantFrom(' Edit ', ', Bash, ', ' Read ', '), ', ') ', ')', ' (', ', f(', 'x', '"', "'", '$(', '`', '\\', '\n'), { maxLength: 8 })
      .map((pieces) => pieces.join(''));
    const scope = fc.oneof(
      fc.constantFrom('git push', 'git log, x', 'npm run a/b'),
      fc.tuple(fc.constantFrom('', 'x', 'git log, a '), fc.constantFrom(...'"\'`$\\#<>;&|!?[]{}(%^\n'), text)
        .map(([before, symbol, rest]) => `${before}${symbol}${rest}`),
    );
    const entry = fc.oneof(
      fc.constantFrom('Read', 'Write', 'Edit').map((tool) => ({ tool, command: undefined, written: tool })),
      scope.map((command) => ({ tool: 'Bash', command, written: `Bash(${command})` })),
    );
    fc.assert(fc.property(fc.array(entry, { minLength: 1, maxLength: 4 }), fc.constantFrom(', ', ' ', '\n', ',\n'), (entries, separator) => {
      const written = entries.map((item) => item.written);
      for (const items of [[written.join(separator)], written]) {
        const rule = ruleOf(agent('disallowedTools:', ...items.map((item) => `  - ${JSON.stringify(item)}`)))!;
        for (const { tool, command } of entries) {
          expect(deviceHostedSubagentAllows('reviewer', tool, new Map([['reviewer', rule]]), { command })).toBe(false);
        }
      }
    }), { numRuns: 2_000 });
  });

  it.each([
    [["Bash(printf ') Read Edit(')", '  Bash(git push)']],
    [["Bash(printf '(')", '  Bash(git push)']],
    [["Bash(printf '('),", '  Write', "  Bash(printf ')')"]],
    [["Bash(printf ')'), Write"]],
    [['Bash(git commit -m "x"), Write']],
    [['Bash(echo $(git log, x) done), Write']],
    [['Bash(python -c "print(1) or print(2)")']],
    [['Bash(git push, Bash(rm), Write']],
  ])('marks a deny list unreadable when its entries are unclear in %j', (lines) => {
    expect(ruleOf(agent(`disallowedTools: ${lines[0]}`, ...lines.slice(1)))?.unreadable).toEqual(['disallowedTools']);
  });

  it('accepts the kebab-case key and prefers the documented one', () => {
    expect(ruleOf(agent('disallowed-tools:', '  - Bash'))).toEqual({ disallowedTools: ['Bash'] });
    expect(ruleOf(agent('disallowed-tools: Bash', 'disallowedTools: Write'))).toEqual({ disallowedTools: ['Write'] });
  });

  it('ignores the kebab-case key when the documented one is present but empty', () => {
    for (const value of ['', ' []', ' ""']) {
      expect(ruleOf(agent('disallowed-tools: Write', `disallowedTools:${value}`))).toEqual({});
      expect(ruleOf(agent('note: a: b', 'disallowed-tools: Write', `disallowedTools:${value}`))).toEqual({});
    }
  });

  it('returns no limit when the agent sets none or denies nothing', () => {
    for (const fields of [[], ['model: haiku'], ['disallowedTools:'], ['disallowedTools: []'], ['disallowedTools: ""']]) {
      expect(ruleOf(agent(...fields))).toEqual({});
    }
    expect(ruleOf(agent('metadata:', '  tools: Read', '  disallowedTools: 5'))).toEqual({});
  });

  it('keeps an empty allow list as allowing nothing', () => {
    for (const value of ['', ' []', ' ""', ' # none']) expect(ruleOf(agent(`tools:${value}`))).toEqual({ tools: [] });
  });

  it.each<[string, string[]]>([
    ['an unclosed list', ['FIELD: [Write']],
    ['a list without commas', ['FIELD: ["Write" "Edit"]']],
    ['another separator', ['FIELD: Write;Edit']],
    ['a full-width separator', ['FIELD: Write、Edit']],
    ['an unclosed scope', ['FIELD: Bash(git push, Write']],
    ['an unclosed nested scope', ['FIELD: Bash(a (b) && c']],
    ['an unclosed scope before a closed one', ['FIELD: Bash(git push, Bash(rm)']],
    ['a mapping', ['FIELD:', '  Write: true']],
    ['a nested list', ['FIELD:', '  - [Write, Edit]']],
    ['a number', ['FIELD: 5']],
    ['a list that lost its dashes', ['FIELD:', 'Write', 'Edit']],
    ['an unknown alias', ['FIELD: *missing']],
  ])('marks %s as unreadable', (_label, lines) => {
    for (const field of ['tools', 'disallowedTools']) {
      expect(ruleOf(agent(...lines.map((line) => line.replaceAll('FIELD', field))))?.unreadable).toEqual([field]);
    }
  });

  it.each([
    [[' Read, 5'], [' Write, 5']],
    [[' [Read, 5]'], [' [Write, 5]']],
    [['', '  - Read', '  - 5'], ['', '  - Write', '  - 5']],
    [['', '  - Read, 5'], ['', '  - Write, 5']],
    [[' Read, Bash(git'], [' Write, Bash(git']],
  ])('keeps the readable entries next to an unreadable one in %j', ([tools, ...toolItems], [denied, ...deniedItems]) => {
    expect(ruleOf(agent(`tools:${tools}`, ...toolItems, `disallowedTools:${denied}`, ...deniedItems)))
      .toEqual({ tools: ['Read'], disallowedTools: ['Write'], unreadable: ['tools', 'disallowedTools'] });
  });

  it('reads the limits when another field is not valid YAML', () => {
    const broken = (...fields: string[]) => ['---', 'name: reviewer', 'description: Use when: needed', ...fields, '---', 'Body'].join('\n');
    expect(ruleOf(broken('tools: [Read, Bash(git log:*)]', 'disallowedTools:', '  - "Write" # a', '  - Edit')))
      .toEqual({ tools: ['Read', 'Bash(git log:*)'], disallowedTools: ['Write', 'Edit'] });
    expect(ruleOf(broken())).toEqual({});
  });

  it('keeps command scopes with colons when another field is not valid YAML', () => {
    for (const value of ['Bash(git push:*), Write', '[Bash(git push:*), Write]', '"Bash(git push:*)", Write']) {
      expect(ruleOf(agent('note: a: b', `tools: ${value}`))).toEqual({ tools: ['Bash(git push:*)', 'Write'] });
    }
  });

  it('reads a limit that YAML merges into another key', () => {
    expect(ruleOf(agent('disallowedTools:Write, Bash(git commit -m "x: y")')))
      .toEqual({ disallowedTools: ['Write', 'Bash(git commit -m "x: y")'] });
  });

  it.each(['tools', 'disallowedTools', 'disallowed-tools'])('ignores %s inside another field of a readable header', (field) => {
    for (const lines of [
      ['{"name":"reviewer","metadata":{', `"${field}":["Write"]`, '}}'],
      ['{"name":"reviewer","metadata":{', `"${field}": 5`, '}}'],
      ['{', '"name": "reviewer",', '"metadata": {', `${field}: Write`, '}', '}'],
    ]) {
      const rule = ruleOf(['---', ...lines, '---', 'Body'].join('\n'))!;
      expect(rule).toEqual({});
      expect(deviceHostedSubagentAllows('reviewer', 'Read', new Map([['reviewer', rule]]))).toBe(true);
    }
  });

  it('keeps top-level limits next to a nested field with the same name', () => {
    const flow = (limit: string) => ['---', '{"name":"reviewer",', limit, '"metadata":{', '"tools":["Read"],', '"disallowedTools":["Edit"]', '}}', '---', 'Body'].join('\n');
    expect(ruleOf(flow('"disallowedTools":["Write"],'))).toEqual({ disallowedTools: ['Write'] });
    expect(ruleOf(flow('"disallowed-tools":["Write"],'))).toEqual({ disallowedTools: ['Write'] });
    expect(ruleOf(flow('"tools":["Glob"],'))).toEqual({ tools: ['Glob'] });
    expect(ruleOf(flow('"disallowedTools":{"Write":true},'))).toEqual({ unreadable: ['disallowedTools'] });
  });

  it('stays strict about a nested limit when the header is not valid YAML', () => {
    const rule = ruleOf(agent('note: a: b', 'metadata: {', '"disallowedTools":["Write"]', '}'))!;
    expect(rule.unreadable).toEqual(['disallowedTools']);
    expect(deviceHostedSubagentAllows('reviewer', 'Read', new Map([['reviewer', rule]]))).toBe(false);
  });

  it('reads an unquoted wildcard', () => {
    expect(ruleOf(agent('tools: *'))).toEqual({ tools: ['*'] });
    expect(ruleOf(agent('tools: * # all'))).toEqual({ tools: ['*'] });
  });

  it('finds the header with trailing spaces, an indented end or no body', () => {
    const fields = ['name: reviewer', 'disallowedTools: Write'];
    for (const [open, close] of [['---  ', '---'], ['---', '---  '], ['---', '  ---'], ['---', '----']]) {
      expect(ruleOf([open, ...fields, close, 'Body'].join('\n'))).toEqual({ disallowedTools: ['Write'] });
      expect(ruleOf([open, ...fields, close].join('\n'))).toEqual({ disallowedTools: ['Write'] });
    }
  });

  it('keeps the name as written', () => {
    const nameOf = (name: string) => parseClaudeAgentToolRule(`---\nname: ${name}\n---\n`)?.name;
    expect(nameOf('"docs" # note')).toBe('docs');
    expect(nameOf('2026-01-01')).toBe('2026-01-01');
  });

  it('ignores files without a YAML header or a name', () => {
    for (const text of [
      '', '# Just markdown', '\n---\nname: a\n---\n', '---\nname: a\n', '---\ntools: Read\n---\n', '---\njust text\n---\n',
      '---js\nmodule.exports = { name: "a" }\n---\n',
    ]) {
      expect(parseClaudeAgentToolRule(text)).toBeNull();
    }
  });
});
