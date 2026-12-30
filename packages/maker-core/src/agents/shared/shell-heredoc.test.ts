import { describe, expect, it } from 'vitest';

import {
  classifyShellCommand,
  commandExecutableNames,
  findCatastrophicDeleteTarget,
  isReadOnlyShellInspectionCommand,
  shellCommandReadsCredentials,
} from './auto-review.js';

const roots = ['/work/project'];
const homeDir = '/home/tester';

describe('shell heredoc command splitting', () => {
  it('checks commands following a heredoc whose body contains an unmatched apostrophe', () => {
    const deleteAfterApostrophe = [
      'cat <<EOF > a.md',
      "it's",
      'EOF',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(deleteAfterApostrophe, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(classifyShellCommand(deleteAfterApostrophe, roots)).toBe('prompt-each-time');

    const dotenvAfterApostrophe = [
      'cat <<EOF > a.md',
      "it's",
      'EOF',
      "cat .env # '",
    ].join('\n');
    expect(shellCommandReadsCredentials(dotenvAfterApostrophe, roots)).toBe(true);
    expect(classifyShellCommand(dotenvAfterApostrophe, roots)).toBe('prompt-each-time');

    const dotenvWithoutTrailingQuote = [
      'cat <<EOF > a.md',
      "it's",
      'EOF',
      'cat .env',
    ].join('\n');
    expect(shellCommandReadsCredentials(dotenvWithoutTrailingQuote, roots)).toBe(true);
  });

  it('still blocks commands following an ordinary heredoc body', () => {
    const command = [
      'cat <<EOF > a.md',
      'hi',
      'EOF',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it('does not treat literal commands written inside a heredoc body as executable commands', () => {
    for (const command of [
      "cat <<EOF > a.md\nrm -rf ~\nEOF",
      "cat <<'EOF' > a.md\nrm -rf ~\nEOF",
      "cat <<'EOF' > a.md\n{ rm -rf ~; }\nEOF",
      "cat <<'EOF' > a.md\n$(rm -rf ~)\nEOF",
      "cat <<'EOF' > a.md\n`rm -rf ~`\nEOF",
      'cat <<"EOF" > a.md\n$(rm -rf ~)\nEOF',
      'cat <<\\EOF > a.md\n$(rm -rf ~)\nEOF',
      "cat <<E'O'F > a.md\n$(rm -rf ~)\nEOF",
      "cat <<-'EOF' > a.md\n\t$(rm -rf ~)\n\tEOF",
      `git commit -m "$(cat <<'EOF'\ndocs: explain rm -rf ~ and don't break\nEOF\n)"`,
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' }), command).toBeNull();
    }

    for (const command of [
      "cat <<'EOF' > a.md\ncat .env\nEOF",
      "cat <<'EOF' > a.md\n$(cat .env)\nEOF",
      'cat <<"EOF" > a.md\n`cat .env`\nEOF',
      'cat <<\\EOF > a.md\n$(cat .env)\nEOF',
    ]) {
      expect(shellCommandReadsCredentials(command, roots), command).toBe(false);
    }

    expect(classifyShellCommand("cat <<'EOF' > a.md\n$(rm -rf ~)\nEOF", roots)).toBe('prompt');
    expect(classifyShellCommand("cat <<EOF\nhello\nEOF", roots)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand("cat <<EOF\nhello\nEOF", roots)).toBe(false);
  });

  it('still checks command substitutions inside unquoted heredoc bodies', () => {
    for (const command of [
      'cat <<EOF > a.md\n$(rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(r\\m -rf ~)\nEOF',
      'cat <<EOF > a.md\n$\\\n(rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$\\\n(r\\m -rf ~)\nEOF',
      'cat <<EOF > a.md\n`rm -rf ~`\nEOF',
      "cat <<EOF > a.md\nit's $(rm -rf ~)\nEOF",
      "cat <<EOF > a.md\n'$(rm -rf ~)'\nEOF",
      'cat <<-EOF > a.md\n\t$(rm -rf ~)\n\tEOF',
      'cat <<EOF > a.md\n\\\\$(rm -rf ~)\nEOF',
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }

    for (const command of [
      'cat <<EOF > a.md\n$(cat .env)\nEOF',
      'cat <<EOF > a.md\n$(c\\at .env)\nEOF',
      'cat <<EOF > a.md\n`cat .env`\nEOF',
      "cat <<EOF > a.md\nit's $(cat .env)\nEOF",
    ]) {
      expect(shellCommandReadsCredentials(command, roots), command).toBe(true);
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }

    expect(findCatastrophicDeleteTarget('cat <<EOF > a.md\n\\$(rm -rf ~)\nEOF', roots, { homeDir, platform: 'linux' }))
      .toBeNull();
    expect(findCatastrophicDeleteTarget('cat <<EOF > a.md\n\\`rm -rf ~\\`\nEOF', roots, { homeDir, platform: 'linux' }))
      .toBeNull();
  });

  it('handles <<- tab stripping, empty delimiters, multiple heredocs on one line, and nested heredocs', () => {
    const strippedTabs = [
      'cat <<-EOF > a.md',
      "\tit's",
      '\t\tEOF',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(strippedTabs, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const emptyDelim = [
      "cat <<'' > a.md",
      "it's",
      '',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(emptyDelim, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const multipleHeredocs = [
      'cat <<EOF1 > a.md && cat <<EOF2 > b.md',
      "it's first",
      'EOF1',
      "it's second",
      'EOF2',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(multipleHeredocs, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const mixedQuotedMultiple = [
      "cat <<'EOF1' > a.md; cat <<EOF2 > b.md",
      '$(rm -rf ~)',
      'EOF1',
      '$(rm -rf ~)',
      'EOF2',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(mixedQuotedMultiple, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const bothQuotedMultiple = [
      "cat <<'EOF1' > a.md; cat <<'EOF2' > b.md",
      '$(rm -rf ~)',
      'EOF1',
      'rm -rf ~',
      'EOF2',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(bothQuotedMultiple, roots, { homeDir, platform: 'linux' })).toBeNull();

    const nestedInCommandSub = [
      'msg=$(cat <<EOF',
      "it's",
      'EOF',
      ')',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(nestedInCommandSub, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const nestedInDoubleQuotedSub = [
      'msg="$(cat <<EOF',
      'say "hi',
      'EOF',
      ')"',
      'rm -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(nestedInDoubleQuotedSub, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const backslashAfterHeredoc = [
      'cat <<EOF > a.md',
      "it's",
      'EOF',
      'r\\m -rf ~',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(backslashAfterHeredoc, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    const braceBlockAfterHeredoc = [
      'cat <<EOF > a.md',
      "it's",
      'EOF',
      '{ rm -rf ~; }',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(braceBlockAfterHeredoc, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');

    expect(commandExecutableNames("cat <<EOF > a.md\nit's\nEOF\nwc -l a.md")).toEqual(['cat', 'wc']);
  });

  it('still inspects heredoc bodies fed into a shell executor', () => {
    for (const command of [
      "sh <<'EOF'\nrm -rf ~\nEOF",
      "sh <<'EOF'\nr\\m -rf ~\nEOF",
      "cat <<'EOF' | bash\nrm -rf ~\nEOF",
      "cat <<'EOF' |& bash\nrm -rf ~\nEOF",
      "{ cat <<'EOF'; } | bash\nrm -rf ~\nEOF",
      "{ cat <<'EOF' | bash; }\nrm -rf ~\nEOF",
      "s'h' <<'EOF'\nrm -rf ~\nEOF",
      "<<EOF sh\nrm -rf ~\nEOF",
      "<<'EOF' /bin/sh\nrm -rf ~\nEOF",
      "timeout 1 sh <<EOF\nrm -rf ~\nEOF",
      "timeout --signal=KILL 5 bash <<'EOF'\nrm -rf ~\nEOF",
      "nice -n 10 env -u FOO sh <<'EOF'\nrm -rf ~\nEOF",
      "if true; then sh <<'EOF'\nrm -rf ~\nEOF\nfi",
      "flock /tmp/lock sh <<'EOF'\nrm -rf ~\nEOF",
      "./cat <<'EOF'\nrm -rf ~\nEOF",
      "cat <<EOF |\nrm -rf ~\nEOF\nbash",
      "cat <<'EOF' | # continued pipeline\nrm -rf ~\nEOF\nbash",
      "cat <<'EOF' |&\nrm -rf ~\nEOF\nbash",
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
    expect(shellCommandReadsCredentials("bash <<'EOF'\ncat .env\nEOF", roots)).toBe(true);
    expect(shellCommandReadsCredentials("bash <<'EOF'\nc\\at .env\nEOF", roots)).toBe(true);
    expect(shellCommandReadsCredentials("<<EOF sh\ncat .env\nEOF", roots)).toBe(true);
    expect(shellCommandReadsCredentials("timeout 1 sh <<'EOF'\ncat .env\nEOF", roots)).toBe(true);
    expect(shellCommandReadsCredentials("if true; then sh <<'EOF'\ncat .env\nEOF\nfi", roots)).toBe(true);
    expect(shellCommandReadsCredentials("flock /tmp/lock sh <<'EOF'\ncat .env\nEOF", roots)).toBe(true);
    expect(shellCommandReadsCredentials("cat <<'EOF' |\ncat .env\nEOF\nbash", roots)).toBe(true);
    expect(findCatastrophicDeleteTarget("cat <<'EOF' | tee a.md\nrm -rf ~\nEOF", roots, { homeDir, platform: 'linux' }))
      .toBeNull();
    expect(findCatastrophicDeleteTarget("<<'EOF' cat > a.md\nrm -rf ~\nEOF", roots, { homeDir, platform: 'linux' }))
      .toBeNull();
  });

  it('handles dollar-quoted delimiters, substitution-shaped delimiters, and backslash-continued unquoted delimiters conservatively', () => {
    for (const command of [
      "cat <<$'EOF'\nbody\nEOF\nrm -rf ~\n$EOF",
      "cat <<$'EOF'\nit's\nEOF\nrm -rf ~\n$EOF",
      "cat <<$'EOF'\nit's\nEOF\nr\\m -rf ~\n$EOF",
      "cat <<$\"EOF\"\nbody\nEOF\nrm -rf ~\n$EOF",
      'cat <<$(echo EOF)\nbody\n$(echo EOF)\nrm -rf ~\n$',
      'cat <<`echo EOF`\nbody\n`echo EOF`\nrm -rf ~\nEOF',
      'cat <<${EOF}\nbody\n${EOF}\nrm -rf ~\n$',
      'cat <<EOF\nbody\nE\\\nOF\nrm -rf ~\nEOF',
      'cat <<EOF\nbody\nE\\\nOF\nr\\m -rf ~\nEOF',
      'cat <<-EOF\nbody\n\tE\\\nOF\nrm -rf ~\nEOF',
      'cat <<EOF\nfoo \\\nEOF\nrm -rf ~\nEOF',
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }

    for (const command of [
      "cat <<$'EOF'\nbody\nEOF\ncat .env\n$EOF",
      'cat <<$(echo EOF)\nbody\n$(echo EOF)\ncat .env\n$',
      'cat <<EOF\nbody\nE\\\nOF\ncat .env\nEOF',
      "cat <<$'EOF'\nhello\nEOF",
    ]) {
      expect(shellCommandReadsCredentials(command, roots), command).toBe(true);
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }

    expect(findCatastrophicDeleteTarget("cat <<'EOF' > a.md\nE\\\nOF\nrm -rf ~\nEOF", roots, { homeDir, platform: 'linux' }))
      .toBeNull();
    expect(findCatastrophicDeleteTarget('cat <<EOF > a.md\nE\\\\\nOF\nrm -rf ~\nEOF', roots, { homeDir, platform: 'linux' }))
      .toBeNull();
    expect(findCatastrophicDeleteTarget('cat <<EOF > a.md\nhello \\\nworld\nEOF\nrm -rf ~', roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
  });

  it('handles CRLF line endings and requires exact delimiter line match', () => {
    const crlf = "cat <<EOF > a.md\r\nit's\r\nEOF\r\nrm -rf ~";
    expect(findCatastrophicDeleteTarget(crlf, roots, { homeDir, platform: 'linux' })?.reason).toBe('home-dir');
    const partialMatch = "cat <<EOF > a.md\nEOF_NOT_YET\n EOF\nEOF\nrm -rf ~";
    expect(findCatastrophicDeleteTarget(partialMatch, roots, { homeDir, platform: 'linux' })?.reason).toBe('home-dir');
  });

  it('fails closed when a heredoc delimiter is missing', () => {
    for (const command of [
      'cat <<EOF > a.md\nhello',
      'cat <<EOF',
      "cat <<EOF > a.md\nit's\nrm -rf ~",
      "cat <<-EOF > a.md\n\tit's\n  EOF\nrm -rf ~",
    ]) {
      expect(shellCommandReadsCredentials(command, roots), command).toBe(true);
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
      expect(isReadOnlyShellInspectionCommand(command, roots), command).toBe(false);
    }

    expect(findCatastrophicDeleteTarget("cat <<EOF > a.md\nit's\nrm -rf ~", roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(findCatastrophicDeleteTarget("cat <<-EOF > a.md\n\tit's\n  EOF\nrm -rf ~", roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(findCatastrophicDeleteTarget('cat <<EOF > a.md\nhello', roots, { homeDir, platform: 'linux' }))
      .toBeNull();
  });

  it('does not confuse here-strings or arithmetic bit shifts with heredocs', () => {
    expect(classifyShellCommand('cat <<<.env', roots)).toBe('auto-approve');
    expect(shellCommandReadsCredentials('n=$((1 << 2))\necho ok', roots)).toBe(false);
    expect(shellCommandReadsCredentials('(( x = 1 << 2 ))\necho ok', roots)).toBe(false);
    expect(findCatastrophicDeleteTarget('n=$((1 << 2))\nrm -rf ~', roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
  });

  it('preserves execution order and inherited cwd for retained heredoc bodies', () => {
    const command = [
      'cd ~',
      "sh <<'EOF'",
      'rm -rf ../tester',
      'EOF',
      'cd /work/project/subdir',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it('does not treat redefined functions or aliases as pure data heredoc consumers', () => {
    for (const command of [
      "cat() { sh; }\ncat <<'EOF'\nrm -rf ~\nEOF",
      "cat() { sh; }; cat <<'EOF'\nrm -rf ~\nEOF",
      "function cat { sh; }\ncat <<'EOF'\nrm -rf ~\nEOF",
      "alias cat=sh\ncat <<'EOF'\nrm -rf ~\nEOF",
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
  });

  it('handles case-pattern parentheses inside unquoted heredoc command substitutions', () => {
    for (const command of [
      'cat <<EOF > a.md\n$(case x in x)\nrm -rf ~\n;; esac)\nEOF',
      'cat <<EOF > a.md\n$(case x in x)\nr\\m -rf ~\n;; esac)\nEOF',
      'cat <<EOF > a.md\n$(echo ok; case x in x) echo esac; rm -rf ~ ;; esac)\nEOF',
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
    expect(shellCommandReadsCredentials('cat <<EOF > a.md\n$(case x in x)\ncat .env\n;; esac)\nEOF', roots))
      .toBe(true);
  });

  it('keeps non-ASCII whitespace such as U+00A0 inside heredoc delimiter words', () => {
    const command = 'cat <<EOF\u00A0\nbody\nEOF\u00A0\nrm -rf ~\nEOF';
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it('keeps input-FD duplication inside the inspected heredoc pipeline', () => {
    const command = "cat <<'EOF' 0<&0 | sh\nrm -rf ~\nEOF";
    expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason)
      .toBe('home-dir');
    expect(classifyShellCommand(command, roots)).toBe('prompt-each-time');
  });

  it('scans retained heredoc chunks for executable brace blocks', () => {
    for (const command of [
      "sh <<'EOF'\nf() { rm -rf ~; }; f\nEOF",
      "sh <<'EOF'\n{ rm -rf ~; }\nEOF",
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
    expect(
      findCatastrophicDeleteTarget("cat <<'EOF' > a.md\nf() { rm -rf ~; }; f\nEOF", roots, { homeDir, platform: 'linux' }),
    ).toBeNull();
  });

  it('skips parameter expansions when matching command substitution parentheses in heredocs', () => {
    for (const command of [
      'cat <<EOF > a.md\n$(echo ${x:-)}; rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(echo "${x:-)}"; rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(echo ${x:-(}; rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(echo ${#x}; rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(echo ${x:-${y:-)}}; rm -rf ~)\nEOF',
      'cat <<EOF > a.md\n$(echo ${x:-$(echo ok)}; rm -rf ~)\nEOF',
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
    expect(shellCommandReadsCredentials('cat <<EOF > a.md\n$(echo ${x:-)}; cat .env)\nEOF', roots))
      .toBe(true);
  });

  it('preserves one shell scope across multiple retained heredoc chunks', () => {
    for (const command of [
      [
        "sh <<'EOF'",
        'cd ~',
        "sh <<'INNER'",
        'echo ok',
        'INNER',
        'rm -rf ../tester',
        'EOF',
      ].join('\n'),
      [
        'cat <<EOF > a.md',
        '$(cd ~',
        "sh <<'INNER'",
        'echo ok',
        'INNER',
        'rm -rf ../tester)',
        'EOF',
      ].join('\n'),
    ]) {
      expect(findCatastrophicDeleteTarget(command, roots, { homeDir, platform: 'linux' })?.reason, command)
        .toBe('home-dir');
      expect(classifyShellCommand(command, roots), command).toBe('prompt-each-time');
    }
    const isolated = [
      "sh <<'EOF'",
      'cd ~',
      'EOF',
      'rm -rf ../tester',
    ].join('\n');
    expect(findCatastrophicDeleteTarget(isolated, roots, { homeDir, platform: 'linux' }))
      .toBeNull();
  });
});
