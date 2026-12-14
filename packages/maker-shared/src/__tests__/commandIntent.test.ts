import { describe, expect, it } from 'vitest';
import {
  commandIntentFromActions,
  commandIntentsFromActions,
  commandIntentFromCommand,
} from '../commandIntent';

describe('commandIntentFromActions — codex commandActions 解析', () => {
  it('maps read actions with name and path', () => {
    expect(
      commandIntentFromActions([
        { type: 'read', command: 'cat src/app.ts', name: 'app.ts', path: '/repo/src/app.ts' },
      ]),
    ).toEqual({ action: 'read', target: 'app.ts', path: '/repo/src/app.ts' });
  });

  it('falls back to basename when read action has no name', () => {
    expect(commandIntentFromActions([{ type: 'read', command: 'cat x', path: '/repo/src/app.ts' }])).toEqual({
      action: 'read',
      target: 'app.ts',
      path: '/repo/src/app.ts',
    });
  });

  it('maps listFiles with and without path', () => {
    expect(commandIntentFromActions([{ type: 'listFiles', command: 'ls src', path: 'src' }])).toEqual({
      action: 'list',
      target: 'src',
    });
    expect(commandIntentFromActions([{ type: 'listFiles', command: 'ls' }])).toEqual({ action: 'list' });
  });

  it('maps search with query, falling back to path-only search', () => {
    expect(
      commandIntentFromActions([{ type: 'search', command: 'rg foo src', query: 'foo', path: 'src' }]),
    ).toEqual({ action: 'search', target: 'foo', path: 'src' });
    expect(commandIntentFromActions([{ type: 'search', command: 'rg', path: 'src' }])).toEqual({
      action: 'search',
      target: 'src',
    });
  });

  it('takes the first renderable action from a pipeline, skipping unknowns', () => {
    expect(
      commandIntentFromActions([
        { type: 'unknown', command: 'ps aux' },
        { type: 'search', command: 'grep node', query: 'node' },
      ]),
    ).toEqual({ action: 'search', target: 'node' });
  });

  it('preserves every safe structured action for multi-row presentation', () => {
    const actions = [
      { type: 'read', command: 'cat src/a.ts', name: 'a.ts', path: '/repo/src/a.ts' },
      { type: 'search', command: 'rg TODO src', query: 'TODO', path: 'src' },
      { type: 'listFiles', command: 'ls tests', path: 'tests' },
    ];
    expect(commandIntentsFromActions(actions)).toEqual([
      { action: 'read', target: 'a.ts', path: '/repo/src/a.ts' },
      { action: 'search', target: 'TODO', path: 'src' },
      { action: 'list', target: 'tests' },
    ]);
    expect(
      commandIntentsFromActions(actions, 'cat src/a.ts && rg TODO src; ls tests'),
    ).toHaveLength(3);
    expect(
      commandIntentsFromActions(actions.slice(0, 1), 'cat src/a.ts && rm -rf build'),
    ).toEqual([]);
    expect(commandIntentsFromActions('not-an-array')).toEqual([]);
  });

  it('rejects read actions whose command is not a known read command (executed binaries)', () => {
    expect(
      commandIntentFromActions([{ type: 'read', command: '/bin/rm -rf build', name: 'rm', path: '/bin/rm' }]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([{ type: 'read', name: 'app.ts', path: '/repo/src/app.ts' }]),
    ).toBeUndefined();
  });

  it('rejects the whole action list when the full command shape is unsafe', () => {
    const readAction = { type: 'read', command: 'cat README.md', name: 'README.md', path: '/r/README.md' };
    expect(commandIntentFromActions([readAction], 'cat README.md | tee important.conf')).toBeUndefined();
    expect(commandIntentFromActions([readAction], 'cat README.md > out.conf')).toBeUndefined();
    expect(commandIntentFromActions([readAction], 'cat README.md | head -5')).toMatchObject({
      action: 'read',
      target: 'README.md',
    });
    expect(commandIntentFromActions([readAction])).toMatchObject({ action: 'read' });
  });

  it('rejects sed read actions unless the command is the read-only -n form', () => {
    expect(
      commandIntentFromActions([
        { type: 'read', command: "sed -i '' 's/a/b/' f.ts", name: 'f.ts', path: '/repo/f.ts' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: "sed 's/a/b/' f.ts", name: 'f.ts', path: '/repo/f.ts' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: "sed -n '1,10p' f.ts", name: 'f.ts', path: '/repo/f.ts' },
      ]),
    ).toEqual({ action: 'read', target: 'f.ts', path: '/repo/f.ts' });
    expect(
      commandIntentFromActions([
        { type: 'read', command: "sed -n --in-place '1,10p' f.ts", name: 'f.ts', path: '/repo/f.ts' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand("sed -n --in-place '1,10p' f.ts")).toBeUndefined();
    expect(commandIntentFromCommand("sed -n --in-place=.bak '1,10p' f.ts")).toBeUndefined();
  });

  it('normalizes cd prefixes in action.command and rejects sed script files', () => {
    expect(
      commandIntentFromActions([
        { type: 'search', command: "cd repo && find . -name '*.log' -delete", query: '*.log', path: '.' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: 'cd repo && sed -i "s/a/b/" f.ts', name: 'f.ts', path: '/r/f.ts' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: 'cd repo && cat README.md', name: 'README.md', path: '/r/README.md' },
      ]),
    ).toMatchObject({ action: 'read', target: 'README.md' });
    expect(commandIntentFromCommand('sed -n -f p input.txt')).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: 'sed -n -f p input.txt', name: 'input.txt', path: '/r/input.txt' },
      ]),
    ).toBeUndefined();
  });

  it('rejects search/listFiles actions whose command is a destructive find shape', () => {
    expect(
      commandIntentFromActions([
        { type: 'search', command: 'find . -name "*.log" -delete', query: '*.log', path: '.' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: 'find . -name "*.tmp" -exec rm {} ;', query: '*.tmp' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([{ type: 'listFiles', command: 'find . -delete', path: '.' }]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: 'find src -name "*.ts"', query: '*.ts', path: 'src' },
      ]),
    ).toEqual({ action: 'search', target: '*.ts', path: 'src' });
  });

  it('returns undefined for all-unknown, malformed, or non-array input', () => {
    expect(commandIntentFromActions([{ type: 'unknown', command: 'foo' }])).toBeUndefined();
    expect(commandIntentFromActions([{ type: 'search', command: 'rg' }])).toBeUndefined();
    expect(commandIntentFromActions([null, 'x', 42, ['y'], { type: 'read' }])).toBeUndefined();
    expect(commandIntentFromActions('not-an-array')).toBeUndefined();
    expect(commandIntentFromActions(undefined)).toBeUndefined();
  });
});

describe('commandIntentFromCommand — 本地规则解析', () => {
  it('parses file reads (cat/head/tail/nl/sed -n)', () => {
    expect(commandIntentFromCommand('cat /repo/src/app.ts')).toEqual({
      action: 'read',
      target: 'app.ts',
      path: '/repo/src/app.ts',
    });
    expect(commandIntentFromCommand('head -n 50 README.md')).toEqual({
      action: 'read',
      target: 'README.md',
      path: 'README.md',
    });
    expect(commandIntentFromCommand('cat -n src/index.ts')).toMatchObject({ target: 'index.ts' });
    expect(commandIntentFromCommand("sed -n '120,180p' src/main.ts")).toEqual({
      action: 'read',
      target: 'main.ts',
      path: 'src/main.ts',
    });
    expect(commandIntentFromCommand('nl -ba src/main.ts')).toEqual({
      action: 'read',
      target: 'main.ts',
      path: 'src/main.ts',
    });
    expect(commandIntentFromCommand("nl -ba src/main.ts | sed -n '20,40p'")).toEqual({
      action: 'read',
      target: 'main.ts',
      path: 'src/main.ts',
    });
    expect(commandIntentFromCommand("nl -ba src/main.ts | sed -n '20,40p' other.ts")).toBeUndefined();
    expect(commandIntentFromCommand("nl src/main.ts | sed -n '1w report.txt'")).toBeUndefined();
    expect(commandIntentFromCommand("sed -i '' 's/a/b/' f.ts")).toBeUndefined();
  });

  it('parses directory listing and search commands', () => {
    expect(commandIntentFromCommand('ls -la apps/desktop')).toEqual({ action: 'list', target: 'apps/desktop' });
    expect(commandIntentFromCommand('grep -nE "logger\\.|refin" apps/desktop -r')).toEqual({
      action: 'search',
      target: 'logger\\.|refin',
      path: 'apps/desktop',
    });
    expect(commandIntentFromCommand('rg -A 3 useMemo src/renderer')).toEqual({
      action: 'search',
      target: 'useMemo',
      path: 'src/renderer',
    });
    expect(commandIntentFromCommand('grep -e pattern file.txt')).toEqual({
      action: 'search',
      target: 'pattern',
      path: 'file.txt',
    });
    expect(commandIntentFromCommand('find src -name "*.test.ts"')).toEqual({
      action: 'search',
      target: '*.test.ts',
      path: 'src',
    });
    expect(commandIntentFromCommand('find apps/desktop -type f')).toEqual({
      action: 'list',
      target: 'apps/desktop',
    });
    expect(commandIntentFromCommand('find . -name "*.tmp" -exec rm {} \\;')).toBeUndefined();
    expect(commandIntentFromCommand('find . -name "*.log" -delete')).toBeUndefined();
  });

  it('parses package manager and tool commands', () => {
    expect(commandIntentFromCommand('pnpm install')).toEqual({ action: 'install' });
    expect(commandIntentFromCommand('npm i lodash')).toEqual({ action: 'install', target: 'lodash' });
    expect(commandIntentFromCommand('pnpm add -D vitest')).toEqual({ action: 'install', target: 'vitest' });
    expect(commandIntentFromCommand('pnpm --filter desktop test -- src/x.test.ts')).toEqual({
      action: 'test',
    });
    expect(commandIntentFromCommand('npm run build')).toEqual({ action: 'build' });
    expect(commandIntentFromCommand('pnpm test:migration-replay')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('npx vitest run')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('pnpm lint')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('tsc --noEmit')).toEqual({ action: 'typecheck' });
    expect(commandIntentFromCommand('cargo clippy')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('go test ./...')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('pnpm restart:desktop:remote')).toEqual({
      action: 'runScript',
      target: 'restart:desktop:remote',
    });
    expect(commandIntentFromCommand('pnpm run restart:desktop:remote')).toEqual({
      action: 'runScript',
      target: 'restart:desktop:remote',
    });
    expect(commandIntentFromCommand('pnpm --version')).toEqual({ action: 'showVersion', target: 'pnpm' });
    expect(commandIntentFromCommand('pnpm exec prettier --check .')).toEqual({ action: 'checkFormatting' });
    expect(commandIntentFromCommand('pnpm exec prettier --write .')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm publish')).toBeUndefined();
    expect(commandIntentFromCommand('npm set registry https://example.com')).toBeUndefined();
  });

  it('parses common read-only runtime and inspection commands', () => {
    expect(commandIntentFromCommand('node scripts/release.mjs')).toEqual({
      action: 'runScript',
      target: 'release.mjs',
    });
    expect(commandIntentFromCommand('node --check src/index.js')).toEqual({
      action: 'checkSyntax',
      target: 'index.js',
    });
    expect(commandIntentFromCommand('node --version')).toEqual({ action: 'showVersion', target: 'Node.js' });
    expect(commandIntentFromCommand('node -e "console.log(1)"')).toEqual({ action: 'runNodeScript' });
    expect(commandIntentFromCommand("node <<'NODE'\nconsole.log(1)\nNODE")).toBeUndefined();

    expect(commandIntentFromCommand('python3 scripts/audit.py --days 7')).toEqual({
      action: 'runScript',
      target: 'audit.py',
    });
    expect(commandIntentFromCommand('python3 -c "print(1)"')).toEqual({ action: 'runPythonScript' });
    expect(commandIntentFromCommand("perl -0ne 'print' input.txt")).toEqual({ action: 'runPerlScript' });
    expect(commandIntentFromCommand('perl -I lib -c scripts/check.pl')).toEqual({
      action: 'checkSyntax',
      target: 'check.pl',
    });
    expect(commandIntentFromCommand('swiftc -typecheck native/helper.swift')).toEqual({
      action: 'typecheck',
      target: 'helper.swift',
    });
    expect(commandIntentFromCommand('swiftc native/helper.swift -O -o /tmp/helper')).toEqual({
      action: 'build',
      target: 'helper.swift',
    });
    expect(commandIntentFromCommand("xcrun swift -e 'print(1)'")).toEqual({ action: 'runSwiftScript' });

    expect(commandIntentFromCommand("jq '.name' package.json")).toEqual({
      action: 'parseJson',
      target: 'package.json',
    });
    expect(commandIntentFromCommand('jq --help')).toBeUndefined();
    expect(commandIntentFromCommand('wc -l src/index.ts')).toEqual({ action: 'count', target: 'index.ts' });
    expect(commandIntentFromCommand('wc --help')).toBeUndefined();
    expect(commandIntentFromCommand('pwd -P')).toEqual({ action: 'showCurrentDirectory' });
    expect(commandIntentFromCommand("date '+%Y-%m-%d %H:%M'")).toEqual({ action: 'showDateTime' });
    expect(commandIntentFromCommand('date -s tomorrow')).toBeUndefined();
    expect(commandIntentFromCommand('command -v pnpm')).toEqual({ action: 'locateCommand', target: 'pnpm' });
    expect(commandIntentFromCommand('which -a node pnpm')).toEqual({
      action: 'locateCommand',
      target: 'node pnpm',
    });
    expect(commandIntentFromCommand('ps aux')).toEqual({ action: 'inspectProcesses' });
    expect(commandIntentFromCommand('pgrep -fl Cindy')).toEqual({ action: 'inspectProcesses' });
    expect(commandIntentFromCommand('lsof -i :3333')).toEqual({ action: 'inspectPorts', target: ':3333' });
    expect(commandIntentFromCommand('stat -f "%Sm %N" package.json')).toEqual({ action: 'inspect' });
    expect(commandIntentFromCommand('file -C -m custom.magic')).toBeUndefined();
    expect(commandIntentFromCommand('plutil -p /Applications/Cindy.app/Contents/Info.plist'))
      .toEqual({ action: 'inspect' });
    expect(commandIntentFromCommand('defaults read com.example.Cindy')).toEqual({ action: 'inspectEnvironment' });
    expect(commandIntentFromCommand('xcrun simctl list devices available')).toEqual({
      action: 'inspectEnvironment',
    });
  });

  it('only describes sqlite commands that stay in read-only query mode', () => {
    expect(commandIntentFromCommand("sqlite3 -readonly data.db 'select count(*) from messages'"))
      .toEqual({ action: 'queryDatabase', target: 'data.db' });
    expect(commandIntentFromCommand("sqlite3 -readonly -header -column data.db '.tables'"))
      .toEqual({ action: 'queryDatabase', target: 'data.db' });
    expect(commandIntentFromCommand("sqlite3 'file:data.db?mode=ro' 'select 1'"))
      .toMatchObject({ action: 'queryDatabase' });
    expect(commandIntentFromCommand("sqlite3 data.db 'select count(*) from messages'"))
      .toBeUndefined();
    expect(commandIntentFromCommand("sqlite3 -readonly data.db '.shell rm -rf build'"))
      .toBeUndefined();
    expect(commandIntentFromCommand("sqlite3 -readonly data.db 'delete from messages'"))
      .toBeUndefined();
    expect(commandIntentFromCommand("sqlite3 -readonly data.db \"select load_extension('/tmp/x')\""))
      .toBeUndefined();
    expect(commandIntentFromCommand("sqlite3 -readonly -cmd '.shell touch pwned' data.db 'select 1'"))
      .toBeUndefined();
  });

  it('parses network fetches but rejects mutating curl/wget forms', () => {
    expect(commandIntentFromCommand('curl -s https://api.github.com/repos/x')).toEqual({
      action: 'fetch',
      target: 'https://api.github.com/repos/x',
    });
    expect(commandIntentFromCommand('curl -X DELETE https://api.example/items/1')).toBeUndefined();
    expect(commandIntentFromCommand('curl -XPOST https://api.example/items')).toBeUndefined();
    expect(commandIntentFromCommand('curl -o app.ts https://example.com/app.ts')).toBeUndefined();
    expect(commandIntentFromCommand("curl -d '{\"a\":1}' https://api.example/items")).toBeUndefined();
    expect(commandIntentFromCommand('curl -sO https://example.com/app.ts')).toBeUndefined();
    expect(commandIntentFromCommand('curl -LO https://example.com/app.ts')).toBeUndefined();
    expect(commandIntentFromCommand('curl -fsSLO https://example.com/app.ts')).toBeUndefined();
    expect(commandIntentFromCommand('curl -fsSL https://example.com/api')).toMatchObject({
      action: 'fetch',
    });
    expect(commandIntentFromCommand('wget https://example.com/app.ts')).toBeUndefined();
    expect(commandIntentFromCommand('wget --output-document=x.bin https://example.com/x')).toBeUndefined();
    expect(commandIntentFromCommand('wget --post-data a=1 https://example.com/x')).toBeUndefined();
  });

  it('parses stable Git reads and writes with explicit actions', () => {
    const cases: Array<[string, string]> = [
      ['git status --short', 'gitStatus'],
      ['git -C /repo --no-pager diff --stat', 'gitDiff'],
      ['git log -5 --oneline', 'gitLog'],
      ['git show HEAD:README.md', 'gitShow'],
      ['git add src/app.ts', 'gitAdd'],
      ['git commit -m "fix: parser"', 'gitCommit'],
      ['git fetch origin --prune', 'gitFetch'],
      ['git pull --ff-only', 'gitPull'],
      ['git push origin feature', 'gitPush'],
      ['git rebase origin/main', 'gitRebase'],
      ['git merge --no-ff feature', 'gitMerge'],
      ['git cherry-pick --abort', 'gitCherryPick'],
      ['git stash list', 'gitStash'],
      ['git restore src/app.ts', 'gitRestore'],
      ['git submodule update --init --recursive', 'gitSubmodule'],
      ['git remote -v', 'gitRemote'],
      ['git rev-parse --show-toplevel', 'gitRevParse'],
      ['git branch --show-current', 'gitBranch'],
      ['git grep TODO -- src', 'gitGrep'],
      ['git merge-base main HEAD', 'gitMergeBase'],
      ['git ls-files src', 'gitLsFiles'],
      ['git rev-list --count main..HEAD', 'gitRevList'],
      ['git ls-remote origin HEAD', 'gitLsRemote'],
      ['git worktree list --porcelain', 'gitWorktreeList'],
      ['git worktree add ../preview feature', 'gitWorktreeAdd'],
      ['git worktree remove ../preview', 'gitWorktreeRemove'],
      ['git worktree move ../old ../new', 'gitWorktreeMove'],
      ['git worktree prune', 'gitWorktreePrune'],
    ];
    for (const [command, action] of cases) {
      expect(commandIntentFromCommand(command), command).toEqual({ action });
    }
  });

  it('keeps unusual or destructive Git forms on the raw-command fallback', () => {
    expect(commandIntentFromCommand('git diff --output=changes.patch')).toBeUndefined();
    expect(commandIntentFromCommand('git log --output history.txt')).toBeUndefined();
    expect(commandIntentFromCommand('git commit --amend --no-edit')).toBeUndefined();
    expect(commandIntentFromCommand('git push --force-with-lease origin feature')).toBeUndefined();
    expect(commandIntentFromCommand('git push origin --delete old-branch')).toBeUndefined();
    expect(commandIntentFromCommand("git rebase --exec 'rm -rf /tmp/generated' origin/main")).toBeUndefined();
    expect(commandIntentFromCommand("git rebase --exec='rm -rf /tmp/generated' origin/main")).toBeUndefined();
    expect(commandIntentFromCommand("git rebase -x 'rm -rf /tmp/generated' origin/main")).toBeUndefined();
    expect(commandIntentFromCommand("git rebase -x'rm -rf /tmp/generated' origin/main")).toBeUndefined();
    expect(commandIntentFromCommand("git submodule foreach 'git reset --hard'")).toBeUndefined();
    expect(commandIntentFromCommand("git submodule --quiet foreach --recursive 'rm -rf build'")).toBeUndefined();
    expect(commandIntentFromCommand('git reset --hard HEAD~1')).toBeUndefined();
    expect(commandIntentFromCommand('git branch new-feature')).toBeUndefined();
    expect(commandIntentFromCommand('git branch -D old-feature')).toBeUndefined();
    expect(commandIntentFromCommand('git branch -Dold-feature')).toBeUndefined();
    expect(commandIntentFromCommand('git remote set-url origin git@example.com:x/y.git')).toBeUndefined();
    expect(commandIntentFromCommand('git ls-remote --upload-pack=touch origin')).toBeUndefined();
    expect(commandIntentFromCommand('git grep -Ovim TODO')).toBeUndefined();
  });

  it('parses common gh pr, issue and auth operations', () => {
    const cases: Array<[string, string]> = [
      ['gh pr list --limit 20', 'ghPrList'],
      ['gh pr view 123 --json title', 'ghPrView'],
      ['gh --repo makecindy/cindy pr checks 123', 'ghPrChecks'],
      ['gh pr status', 'ghPrStatus'],
      ['gh pr diff 123', 'ghPrDiff'],
      ['gh pr create --title fix', 'ghPrCreate'],
      ['gh pr edit 123 --add-label bug', 'ghPrEdit'],
      ['gh pr comment 123 --body fixed', 'ghPrComment'],
      ['gh pr review 123 --approve', 'ghPrReview'],
      ['gh pr merge 123 --squash', 'ghPrMerge'],
      ['gh pr close 123', 'ghPrClose'],
      ['gh pr reopen 123', 'ghPrReopen'],
      ['gh pr checkout 123', 'ghPrCheckout'],
      ['gh issue list', 'ghIssueList'],
      ['gh issue view 7', 'ghIssueView'],
      ['gh issue status', 'ghIssueStatus'],
      ['gh issue create --title bug', 'ghIssueCreate'],
      ['gh issue edit 7 --add-label bug', 'ghIssueEdit'],
      ['gh issue comment 7 --body fixed', 'ghIssueComment'],
      ['gh issue close 7', 'ghIssueClose'],
      ['gh issue reopen 7', 'ghIssueReopen'],
      ['gh auth status', 'ghAuthStatus'],
      ['gh auth login', 'ghAuthLogin'],
      ['gh auth logout', 'ghAuthLogout'],
      ['gh auth refresh', 'ghAuthRefresh'],
      ['gh auth switch', 'ghAuthSwitch'],
      ['gh run list --limit 10', 'ghRunList'],
      ['gh run view 123 --log', 'ghRunView'],
      ['gh run watch 123', 'ghRunWatch'],
      ['gh repo list makecindy', 'ghRepoList'],
    ];
    for (const [command, action] of cases) {
      expect(commandIntentFromCommand(command), command).toEqual({ action });
    }
    expect(commandIntentFromCommand('gh pr ready 123')).toBeUndefined();
    expect(commandIntentFromCommand('gh repo delete owner/repo')).toBeUndefined();
    expect(commandIntentFromCommand('gh repo view owner/repo')).toEqual({
      action: 'ghRepoView',
      target: 'owner/repo',
    });
    expect(commandIntentFromCommand('gh search prs "is:open review-requested:@me"')).toEqual({
      action: 'ghSearch',
    });
    expect(commandIntentFromCommand('gh run delete 123')).toBeUndefined();
  });

  it('distinguishes gh api queries, mutations and unknown request bodies', () => {
    expect(commandIntentFromCommand('gh api repos/makecindy/cindy/pulls/123')).toEqual({
      action: 'ghApiQuery',
    });
    expect(commandIntentFromCommand('gh api --method GET repos/x/y/issues -f per_page=100')).toEqual({
      action: 'ghApiQuery',
    });
    expect(commandIntentFromCommand('gh api repos/x/y/issues -f title=bug')).toEqual({
      action: 'ghApiMutation',
    });
    expect(commandIntentFromCommand('gh api repos/x/y/issues/1 -X PATCH -f state=closed')).toEqual({
      action: 'ghApiMutation',
    });
    expect(
      commandIntentFromCommand("gh api graphql -f query='query { viewer { login } }'"),
    ).toEqual({ action: 'ghApiQuery' });
    expect(
      commandIntentFromCommand("gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'"),
    ).toEqual({ action: 'ghApiMutation' });
    expect(commandIntentFromCommand('gh api graphql --input request.json')).toEqual({ action: 'ghApiCall' });
    expect(commandIntentFromCommand('gh api graphql --input request.json -X POST')).toEqual({ action: 'ghApiCall' });
    expect(commandIntentFromCommand('gh api -f title=bug')).toEqual({ action: 'ghApiCall' });
    expect(commandIntentFromCommand('gh api repos/x/y -X OPTIONS')).toEqual({ action: 'ghApiCall' });
  });

  it('rejects >&file writes, tree output flags, cd-prefix side effects and zsh =() substitution', () => {
    expect(commandIntentFromCommand('cat secret.txt >&leak.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat a.txt 1>&out')).toBeUndefined();
    expect(commandIntentFromCommand('cat a.txt >& leak.txt')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm test 2>&1')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('tree src -o report.txt')).toBeUndefined();
    expect(commandIntentFromCommand('tree -aR src')).toBeUndefined();
    expect(commandIntentFromCommand('tree src')).toEqual({ action: 'list', target: 'src' });
    expect(commandIntentFromCommand('cd repo > touched && cat README.md')).toBeUndefined();
    expect(commandIntentFromCommand('rg TODO =(rm -rf build)')).toBeUndefined();
    expect(commandIntentFromCommand('rg "=(" src')).toMatchObject({ action: 'search', target: '=(' });
  });

  it('rejects side-effecting sed scripts, fd exec, rg preprocessors and <> redirection', () => {
    expect(commandIntentFromCommand("sed -n '1w out.txt' in.txt")).toBeUndefined();
    expect(commandIntentFromCommand("sed -n 's/a/b/p' in.txt")).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'read', command: "sed -n '1w out.txt' in.txt", name: 'in.txt', path: '/r/in.txt' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand("fd '*.tmp' . -x rm {}")).toBeUndefined();
    expect(commandIntentFromCommand("fd '*.tmp' . --exec-batch rm")).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: "fd '*.tmp' . -x rm {}", query: '*.tmp', path: '.' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand('rg --pre=rm TODO src')).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: 'rg --pre=rm TODO src', query: 'TODO', path: 'src' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand('cat <> created.txt')).toBeUndefined();
  });

  it('rejects non-fd >& targets, tree output flags, dirty cd prefixes and zsh =()', () => {
    expect(commandIntentFromCommand('cat secret.txt >&leak.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat secret.txt >& leak.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat secret.txt 1>&out')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm test 2>&1 | tail -5')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('cat a.txt 2>&-')).toMatchObject({ action: 'read' });
    expect(commandIntentFromCommand('tree src -o report.txt')).toBeUndefined();
    expect(commandIntentFromCommand('tree -L 2 src')).toMatchObject({ action: 'list', target: 'src' });
    expect(commandIntentFromCommand('ls -R src')).toMatchObject({ action: 'list', target: 'src' });
    expect(commandIntentFromCommand('cd repo > touched && cat README.md')).toBeUndefined();
    expect(commandIntentFromCommand('cd /repo && pnpm test')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('rg TODO =(rm -rf build)')).toBeUndefined();
    expect(commandIntentFromCommand('cat < =(rm -rf build)')).toBeUndefined();
  });

  it('tracks unquoted metacharacters per character, not per token', () => {
    expect(commandIntentFromCommand('cat README.md>"important.conf"')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo src>"report.txt"')).toBeUndefined();
    expect(commandIntentFromCommand('LOG=x>secret.txt cat README.md')).toBeUndefined();
    expect(commandIntentFromCommand('rg ">" src')).toMatchObject({ action: 'search', target: '>' });
    expect(commandIntentFromCommand('NODE_ENV=test pnpm vitest run')).toEqual({ action: 'test' });
  });

  it('scans curl short bundles with non-letter chars and parses attached regexp values', () => {
    expect(commandIntentFromCommand('curl -#O https://example.com/a.tgz')).toBeUndefined();
    expect(commandIntentFromCommand('curl -# https://example.com/api')).toMatchObject({
      action: 'fetch',
    });
    expect(commandIntentFromCommand('rg --regexp=TODO src')).toEqual({
      action: 'search',
      target: 'TODO',
      path: 'src',
    });
    expect(commandIntentFromCommand('grep -eTODO file.txt')).toEqual({
      action: 'search',
      target: 'TODO',
      path: 'file.txt',
    });
    expect(
      commandIntentFromActions([{ type: 'listFiles', command: 'tree -o report.txt', path: '.' }]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions([{ type: 'listFiles', command: 'tree src', path: 'src' }]),
    ).toEqual({ action: 'list', target: 'src' });
  });

  it('rejects curl trace/stderr outputs and grep/rg -f pattern files', () => {
    expect(commandIntentFromCommand('curl --trace trace.log https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('curl --trace-ascii t.log https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('curl --stderr err.log https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('grep -f patterns.txt file.txt')).toBeUndefined();
    expect(commandIntentFromCommand('rg -f patterns.txt src')).toBeUndefined();
  });

  it('rejects attached fd exec and grep pattern-file short forms', () => {
    expect(commandIntentFromCommand("fd '*.tmp' . -xrm {}")).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: "fd '*.tmp' . -xrm {}", query: '*.tmp', path: '.' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand('grep -fpatterns.txt file.txt')).toBeUndefined();
    expect(commandIntentFromCommand('rg -fpatterns.txt src')).toBeUndefined();
    expect(commandIntentFromCommand('grep -rf patterns.txt dir')).toBeUndefined();
    expect(commandIntentFromCommand('rg -F literal src')).toMatchObject({
      action: 'search',
      target: 'literal',
    });
    expect(commandIntentFromCommand('grep -efoo file.txt')).toMatchObject({
      action: 'search',
      target: 'foo',
    });
  });

  it('rejects tool write modes: eslint --fix, non-noEmit tsc, snapshot updates, curl --etag-save', () => {
    expect(commandIntentFromCommand('eslint --fix src')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm eslint --fix src')).toBeUndefined();
    expect(commandIntentFromCommand('eslint --fix-dry-run src')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('eslint src')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('tsc --init')).toBeUndefined();
    expect(commandIntentFromCommand('tsc -p .')).toBeUndefined();
    expect(commandIntentFromCommand('npx tsc --noEmit')).toEqual({ action: 'typecheck' });
    expect(commandIntentFromCommand('npx vitest run -u')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm jest --updateSnapshot')).toBeUndefined();
    expect(commandIntentFromCommand('curl --etag-save etag.txt https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('npm test -- --updateSnapshot')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm run lint -- --fix')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm lint -- --fix')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm run lint')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('cargo clippy --fix')).toBeUndefined();
    expect(commandIntentFromCommand('cargo clippy')).toEqual({ action: 'lint' });
    expect(commandIntentFromCommand('cat README.md | less --LOG-FILE=copy.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md | less -Ocopy.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md | less')).toMatchObject({ action: 'read' });
    expect(commandIntentFromCommand('curl --libcurl client.c https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand("less '+!touch pwned' README.md")).toBeUndefined();
    expect(commandIntentFromCommand('less README.md')).toMatchObject({ action: 'read' });
    expect(
      commandIntentFromActions([
        { type: 'read', command: "less '+!touch pwned' README.md", name: 'README.md', path: '/r/README.md' },
      ]),
    ).toBeUndefined();
    expect(commandIntentFromCommand('go test -c -o pkg.test ./...')).toBeUndefined();
    expect(commandIntentFromCommand('go test ./...')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('curl --hsts cache.txt https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('curl --alt-svc as.txt https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand("curl -w '%output{report.txt}ok' https://example.com")).toBeUndefined();
    expect(commandIntentFromCommand('rg --files src | head -20')).toEqual({
      action: 'list',
      target: 'src',
    });
    expect(commandIntentFromCommand('cargo test --no-run')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md >"&2"')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md > "&2"')).toBeUndefined();
    expect(commandIntentFromCommand('eslint --fix=true src')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm run lint -- --fix=true')).toBeUndefined();
    expect(commandIntentFromCommand('tsc --noEmit false a.ts')).toBeUndefined();
    expect(commandIntentFromCommand('npx tsc --noEmit false')).toBeUndefined();
    expect(commandIntentFromCommand('tsc --noEmit')).toEqual({ action: 'typecheck' });
  });

  it('rejects curl config files and make with multiple targets', () => {
    expect(commandIntentFromCommand('curl -K opts https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('curl --config opts https://example.com')).toBeUndefined();
    expect(commandIntentFromCommand('make test clean')).toBeUndefined();
    expect(commandIntentFromCommand('make test deploy')).toBeUndefined();
    expect(commandIntentFromCommand('make test')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('make')).toEqual({ action: 'build' });
  });

  it('rejects process substitution and find file-writing actions', () => {
    expect(commandIntentFromCommand('cat <(rm -rf build)')).toBeUndefined();
    expect(commandIntentFromCommand('diff <(sort a.txt) <(sort b.txt)')).toBeUndefined();
    expect(commandIntentFromCommand('cat < <(rm -rf build)')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo < <(rm -rf build)')).toBeUndefined();
    expect(commandIntentFromCommand('rg "<(" src')).toMatchObject({ action: 'search', target: '<(' });
    expect(commandIntentFromCommand("find . -name '*.log' -fprint report.txt")).toBeUndefined();
    expect(commandIntentFromCommand("find . -name '*.log' -fls listing.txt")).toBeUndefined();
    expect(
      commandIntentFromActions([
        { type: 'search', command: "find . -name '*.log' -fprint report.txt", query: '*.log', path: '.' },
      ]),
    ).toBeUndefined();
    expect(
      commandIntentFromActions(
        [{ type: 'read', command: 'cat <(rm -rf build)', name: 'build', path: '/x/build' }],
      ),
    ).toBeUndefined();
  });

  it('strips cd prefixes, env assignments and display-only pipe filters', () => {
    expect(commandIntentFromCommand('cd /repo && pnpm test')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('NODE_ENV=test pnpm vitest run')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('env -u NODE_DEBUG PATH=/opt/node/bin:$PATH node --version'))
      .toEqual({ action: 'showVersion', target: 'Node.js' });
    expect(commandIntentFromCommand('grep -n foo src/a.ts | head -20')).toEqual({
      action: 'search',
      target: 'foo',
      path: 'src/a.ts',
    });
    expect(commandIntentFromCommand('rg -n turnCostUsd src | cut -d: -f1 | sort -u')).toEqual({
      action: 'search',
      target: 'turnCostUsd',
      path: 'src',
    });
    expect(commandIntentFromCommand('ps aux | rg Cindy')).toEqual({ action: 'inspectProcesses' });
    expect(commandIntentFromCommand('ps aux | rg --pre=touch Cindy')).toBeUndefined();
    expect(commandIntentFromCommand('ps aux | rg Cindy process.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat a.txt | cut -d: -f1 b.txt')).toBeUndefined();
    expect(commandIntentFromCommand("find ~/Code -maxdepth 5 \\( -iname '*cindy*' -o -iname '*maker*' \\) -print"))
      .toEqual({ action: 'search', target: '*cindy*', path: '~/Code' });
  });

  it('summarizes safe composite command chains without hiding unknown or mutating segments', () => {
    expect(
      commandIntentFromCommand(
        "sed -n '1,80p' src/register.ts && sed -n '80,160p' src/register.ts",
      ),
    ).toEqual({ action: 'read', target: 'register.ts', path: 'src/register.ts' });
    expect(
      commandIntentFromCommand("sed -n '1,80p' src/a.ts && sed -n '1,80p' src/b.ts"),
    ).toEqual({ action: 'inspect' });
    expect(
      commandIntentFromCommand("rg -n send src && sed -n '1,80p' src/register.ts"),
    ).toEqual({ action: 'inspect' });
    expect(commandIntentFromCommand('rg -n send src && rg -n receive src')).toEqual({
      action: 'search',
    });
    expect(commandIntentFromCommand('git status --short && git diff --stat')).toEqual({
      action: 'inspectRepository',
    });
    expect(commandIntentFromCommand('pnpm typecheck && pnpm test')).toEqual({ action: 'verify' });
    expect(commandIntentFromCommand('node --version && pnpm --version && which pnpm')).toEqual({
      action: 'inspectEnvironment',
    });
    expect(commandIntentFromCommand('pwd && git status --short')).toEqual({ action: 'gitStatus' });
    expect(commandIntentFromCommand('pgrep -fl Cindy || true')).toEqual({ action: 'inspectProcesses' });
    expect(commandIntentFromCommand('test -d node_modules && echo present || echo missing')).toEqual({
      action: 'inspectEnvironment',
    });
    expect(
      commandIntentFromCommand(
        "nl -ba README.md | sed -n '1,20p'; printf '\\n--- package ---\\n'; nl -ba package.json | sed -n '1,20p'",
      ),
    ).toEqual({ action: 'inspect' });
    expect(
      commandIntentFromCommand(
        "cd /repo && sed -n '1,80p' src/a.ts && sed -n '1,80p' src/b.ts",
      ),
    ).toEqual({ action: 'inspect' });
    expect(commandIntentFromCommand('rg TODO src && rm -rf build')).toBeUndefined();
    expect(commandIntentFromCommand('git add . && git commit -m done')).toEqual({
      action: 'modifyRepository',
    });
    expect(
      commandIntentFromCommand(
        'git cherry-pick --abort && git status --short --branch && git merge --no-ff feature',
      ),
    ).toEqual({ action: 'modifyRepository' });
    expect(commandIntentFromCommand('git status --short; rm -rf build')).toBeUndefined();
    expect(commandIntentFromCommand("rg TODO src; printf -v result '%s' ok")).toBeUndefined();
    expect(commandIntentFromCommand('cat a.txt > out.txt && cat b.txt')).toBeUndefined();
  });

  it('parses long known Git/GitHub commands but caps oversized inline payloads', () => {
    const longGitAdd = `git add ${Array.from({ length: 220 }, (_, index) => `src/file-${index}.ts`).join(' ')}`;
    expect(longGitAdd.length).toBeGreaterThan(1000);
    expect(commandIntentFromCommand(longGitAdd)).toEqual({ action: 'gitAdd' });

    const longGraphql = `gh api graphql -f query='query { repository(owner: "x", name: "y") { ${'issues '.repeat(300)} } }'`;
    expect(commandIntentFromCommand(longGraphql)).toEqual({ action: 'ghApiQuery' });
    expect(commandIntentFromCommand(`git add ${'x'.repeat(8200)}`)).toBeUndefined();
  });

  it('bails out on file-writing redirection but keeps harmless stream forms', () => {
    expect(commandIntentFromCommand('cat README.md > important.conf')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo src > report')).toBeUndefined();
    expect(commandIntentFromCommand('cat a.txt >> log.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md>important.conf')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo src>report')).toBeUndefined();
    expect(commandIntentFromCommand('rg "=>" src')).toEqual({
      action: 'search',
      target: '=>',
      path: 'src',
    });
    expect(commandIntentFromCommand('cat foo.txt & rm -rf bar')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md | head -5 > important.conf')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo src | tee report.txt')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md | sort -o important.conf')).toBeUndefined();
    expect(commandIntentFromCommand('cat README.md | uniq dup.txt out.txt')).toBeUndefined();
    expect(commandIntentFromCommand('grep foo src | sort | head -5')).toMatchObject({
      action: 'search',
      target: 'foo',
    });
    expect(commandIntentFromCommand('pnpm test 2>&1 | tail -5')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('grep -n foo src/a.ts | head -20 2>/dev/null')).toMatchObject({
      action: 'search',
      target: 'foo',
    });
    expect(commandIntentFromCommand('cat a.txt 2>/dev/null')).toMatchObject({
      action: 'read',
      target: 'a.txt',
    });
  });

  it('bails out on complex or unparseable shapes', () => {
    expect(commandIntentFromCommand('pnpm build && pnpm test')).toEqual({ action: 'verify' });
    expect(commandIntentFromCommand('pnpm test || echo failed')).toEqual({ action: 'test' });
    expect(commandIntentFromCommand('pnpm test 2>&1; pnpm lint 2>/dev/null')).toEqual({
      action: 'verify',
    });
    expect(commandIntentFromCommand('pnpm test &>/dev/null; pnpm lint')).toEqual({ action: 'verify' });
    expect(commandIntentFromCommand('pnpm test &>test.log; pnpm lint')).toBeUndefined();
    expect(commandIntentFromCommand('pnpm test || rm -rf build')).toBeUndefined();
    expect(commandIntentFromCommand('echo $(date)')).toBeUndefined();
    expect(commandIntentFromCommand('cat <<EOF\nhi\nEOF')).toBeUndefined();
    expect(commandIntentFromCommand('grep "a && b" src')).toEqual({
      action: 'search',
      target: 'a && b',
      path: 'src',
    });
    expect(commandIntentFromCommand('grep "unterminated')).toBeUndefined();
    expect(commandIntentFromCommand('docker ps')).toBeUndefined();
    expect(commandIntentFromCommand('rm -rf node_modules')).toBeUndefined();
    expect(commandIntentFromCommand('')).toBeUndefined();
  });
});
