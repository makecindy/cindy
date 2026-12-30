import { describe, expect, it } from 'vitest';

import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const roots = ['/repo'];
const opts = { cwd: '/repo', platform: 'darwin' as const };
const checkedRepository = { ...opts, gitContentRead: () => true };
const classify = (command: string) => classifyShellCommand(command, roots, opts);
const classifyChecked = (command: string) => classifyShellCommand(command, roots, checkedRepository);

const REVIEWED = [
  'git grep -O TODO',
  'git grep -Oviewer TODO',
  'git grep -nO TODO',
  'git grep -nOviewer TODO',
  'git grep -inOviewer TODO',
  'git grep -lO TODO',
  'git grep -lOviewer TODO',
  'git grep -LOviewer TODO',
  'git grep -nlOviewer TODO -- src',
  'git grep -l -nOviewer TODO',
  'git grep --name-only -iOviewer TODO',
  'git grep -l -e TODO -nOviewer',
  'git grep -3Oviewer TODO',
  'git grep -n -iOviewer TODO',
  'git grep -e TODO -nOviewer',
  'git grep -eTODO -nOviewer',
  'git grep -A 3 -nOviewer TODO',
  'git grep -A3 -nOviewer TODO',
  'git grep --max-depth 2 -nOviewer TODO',
  'git grep -e -- -nOviewer',
  'git grep -f patterns.txt -nOviewer',
  'git --no-pager grep -nOviewer TODO',
  '/usr/bin/git grep -nOviewer TODO',
  'git status && git grep -nOviewer TODO',
  'git grep "-nOviewer" TODO',
  "git grep -n'O'viewer TODO",
  'git grep -n\\Oviewer TODO',
  'git grep \\-nOviewer TODO',
  'git grep -e \\\n -- -nOviewer',
  'git grep --open-files-in-pager TODO',
  'git grep --open-files-in-pager=viewer TODO',
  'git grep --open=viewer TODO',
  'git grep --op TODO',
  'git grep -n --open-files=viewer TODO',
];

const UNCERTAIN = [
  'git grep -nK TODO',
  'git grep -lK TODO',
  'git grep -l$FLAGS TODO',
  'git grep -l -e $PATTERN -- -nOviewer',
  'git grep -n$FLAGS TODO',
  'git grep -$FLAGS TODO',
  'git grep -n? TODO',
  'git grep -e $PATTERN -- -nOviewer',
  'git grep -e$PATTERN -- -nOviewer',
  'git grep -e $PATTERN -e -nOviewer',
];

const DIRECT = [
  'git grep TODO',
  'git grep -n TODO',
  'git grep -in TODO',
  'git grep -rniE "TODO|FIXME" -- src',
  'git grep -nI TODO',
  'git grep -lF TODO',
  'git grep -c TODO',
  'git grep -nw -e TODO',
  'git grep -nP "\\bTODO\\b"',
  'git grep -hHLzpWqvaG TODO',
  'git grep -n -3 TODO',
  'git grep -n3 TODO',
  'git grep -nC3 TODO',
  'git grep -n -A 3 -B 2 TODO',
  'git grep -nm1 TODO',
  'git grep -m 1 TODO',
  'git grep -e TODO',
  'git grep -eTODO',
  'git grep -neTODO',
  'git grep -n -e TODO --and -e FIXME',
  'git grep -n \\( -e TODO --or -e FIXME \\) -- src',
  'git grep -e -DFOO',
  'git grep -n -e -DTODO -- src',
  'git grep -n -e "$PATTERN" -- src',
  'git grep -n -e "TODO$"',
  'git grep -nf TODO.txt',
  'git grep -fTODO.txt',
  'git grep -n --max-depth 2 TODO',
  'git grep --line-number --ignore-case TODO',
  'git grep -n TODO HEAD~1 -- src/OPTIONS.md',
  'git grep -n TODO -- -nOTES.md',
  'git --no-pager grep -n TODO | head -20',
];

const LIST_ONLY = [
  'git grep -l TODO',
  'git grep -L TODO',
  'git grep -il TODO',
  'git grep -lE "TODO|FIXME" -- src',
  'git grep -lm1 TODO',
  'git grep -l -e TODO',
  'git grep -leFOO',
  'git grep -l -e -DFOO',
  'git grep -l -e "$PATTERN" -- src',
  'git grep -lf TODO.txt',
  'git grep --name-only TODO -- docs/OPTIONS.md',
  'git grep -l TODO | head -20',
];

describe('git grep option review', () => {
  it.each(REVIEWED)('reviews viewer options: %j', (command) => {
    expect(classify(command)).not.toBe('auto-approve');
    expect(classifyChecked(command)).not.toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });

  it.each(UNCERTAIN)('reviews unresolved options: %j', (command) => {
    expect(classify(command)).not.toBe('auto-approve');
    expect(classifyChecked(command)).not.toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });

  it.each(DIRECT)('keeps search options direct: %j', (command) => {
    expect(classifyChecked(command)).toBe('auto-approve');
  });

  it.each(LIST_ONLY)('keeps file listing direct: %j', (command) => {
    expect(classify(command)).toBe('auto-approve');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(true);
  });

  it.each([
    'git branch -vd topic',
    'git branch -qD topic',
    'git branch -vm topic',
    'git tag -id v1',
    'git tag -nF notes.txt v1',
  ])('keeps grouped mutation options reviewed: %j', (command) => {
    expect(classify(command)).not.toBe('auto-approve');
  });

  it.each([
    'git branch -avv',
    'git tag -ln',
    'git log -pw',
    'git diff -wb --stat',
    'git ls-files -co',
    'git shortlog -sne',
    'git status -sb',
    'git blame -wCL 1,2 README.md',
  ])('keeps grouped read options direct: %j', (command) => {
    expect(classify(command)).toBe('auto-approve');
  });
});
