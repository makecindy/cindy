import { describe, expect, it } from 'vitest';

import { classifyShellCommand, isReadOnlyShellInspectionCommand } from './auto-review.js';

const roots = ['/repo'];
const opts = { cwd: '/repo', platform: 'darwin' as const };

describe('只读命令选项 — 写入、执行或无法识别的形态送审', () => {
  it.each([
    'sort -o out.txt in.txt',
    'sort -ro out.txt in.txt',
    'sort -uoout.txt in.txt',
    'sort -k1,1 -no out.txt in.txt',
    'sort in.txt -ro out.txt',
    'sort --out=out.txt in.txt',
    'sort --comp=./tool in.txt',
    'sort -T cache in.txt',
    'sort -k -- -o out.txt in.txt',
    'sort -r\\o out.txt in.txt',
    'sort \\\n-ro out.txt in.txt',
    "sort $'-ro' out.txt in.txt",
    'sort $"-ro" out.txt in.txt',
    'sort ${EMPTY}-ro out.txt in.txt',
    'sort {-ro,out.txt} in.txt',
    'base64 -do out.bin in.txt',
    'base64 -Doout.bin in.txt',
    'base64 -i in.txt -o out.b64',
    'base64 --outp=out.b64 in.txt',
    'tree -ao out.txt',
    'tree -Lo 2 out.txt',
    'tree -P -- -o out.txt',
    'tree -R -L 1',
    'yq -Pi .a=1 data.yml',
    'yq -iP .a=1 data.yml',
    'yq --in-pl .a=1 data.yml',
    'yq --inplace=true .a=1 data.yml',
    'yq -s .name data.yml',
    'yq -Ps .name data.yml',
    'yq --split-exp .name data.yml',
    'yq -f -i .a=1 data.yml',
    'ag --pager=./tool needle',
    'ag --page ./tool needle',
    'rg --pre ./tool needle',
    'rg --hostname-bin=./tool needle',
    'file -C -m magic',
    'file -bC -m magic',
    'file --comp -m magic',
    'file -bp data.bin',
    'diff -ul a b',
    'diff --pagin a b',
    'uniq in.txt out.txt',
    'uniq -c in.txt out.txt',
    'uniq --group in.txt out.txt',
    'uniq in.txt -c',
    'uniq -- in.txt out.txt',
    'uniq in{,.txt}',
    'date 010100002030',
    'date -u 010100002030',
    'date -us 2030-01-01',
    'date --se=2030-01-01',
    'date -f %Y 2030',
    'hostname renamed',
    'hostname -F name.txt',
    'ps -axE',
    'ps -auxe',
    'ps -axe',
    'ps -eo pid,environ',
    'find . -fprint0 out.txt',
    'find . -files0-from list.txt',
    'df --sync',
    'ls -~',
    'cat --unknown file.txt',
    'whoami extra --unknown',
  ])('%s', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });

  it.each([
    'curl -sc jar.txt https://example.com/',
    'curl -scjar.txt https://example.com/',
    'curl -so out.html https://example.com/',
    'curl -sO https://example.com/a.txt',
    'curl -vH @headers.txt https://example.com/',
    'curl -vH "Authorization: Bearer x" https://example.com/',
    'curl -sXPOST https://example.com/',
    'curl -sX DELETE https://example.com/',
    'curl -sd a=1 https://example.com/',
    'curl -sL https://example.com/',
    'curl -sK curl.conf https://example.com/',
    'curl -sw @format.txt https://example.com/',
    'curl -m -- -o out.html https://example.com/',
    'curl --etag-sav=etag.txt https://example.com/',
    'curl --hsts cache.txt https://example.com/',
    'curl --alt-svc cache.txt https://example.com/',
    'curl --unknown https://example.com/',
  ])('%s', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('prompt');
    expect(isReadOnlyShellInspectionCommand(command, roots, opts)).toBe(false);
  });
});

describe('只读命令选项 — 常见只读用法直接放行', () => {
  it.each([
    'ls -lahtr', 'ls -la@ src', 'ls -1 --color=never', 'ls -lh --time-style=long-iso',
    'pwd -P', 'cat -n file.txt', 'head -20 file.txt', 'head -n -5 file.txt', 'head -c100 file.txt',
    'tail -n +20 file.txt', 'tail -100f app.log', 'wc -lc file.txt', 'stat -f %z file.txt', "stat -c '%s %n' file.txt",
    'file -b --mime-type image.png', 'which -a node', 'type -a node', 'whoami', 'hostname -s', 'uname -srm',
    'basename -s .ts a.ts', 'dirname src/a.ts', 'realpath --relative-to=. src', 'readlink -f link', 'id -un', 'tty -s',
    "date '+%F %T'", 'date -u +%FT%TZ', 'date -v -1d +%F', 'date -r 1700000000', "date -d '-1 day' +%F",
    "date -j -f '%Y-%m-%d' 2026-01-01 +%s", 'date -Iseconds',
    'grep -rnE "a|b" src --include="[b]ook.ts"', 'grep -n -A3 -B 2 foo src/a.ts', "grep -n -e '--output' src/a.ts",
    "grep -n -- '-o' file.txt", "grep -P '\\d+' file.txt", "grep $'\\t' file.txt", 'grep -m1 foo file.txt',
    'rg -n --hidden -g "[b]ook.ts" foo', "rg -n -e '--pre' src", 'rg -tts -C2 foo', 'rg --files src', 'rg -u foo src',
    'rg -l foo --sort path', 'ag -i foo src', 'ag --nocolor -C2 foo src',
    "find . -name '[b]ook.ts' -not -path './dist/*'", 'find src -type f -mtime -7 -size +10k -print0',
    'find . \\( -name a -o -name b \\) -prune -o -print', 'find -L . -maxdepth 2 -newermt 2026-01-01',
    'tree -L 2', 'tree -aL2 -I node_modules', 'tree --dirsfirst -d', 'du -sh src', 'du -hd1', 'df -h', 'df -hT',
    'ps aux', 'ps -ef', 'ps -axo pid,command', 'ps -p 123 -o pid,etime', 'ps -u me', 'ps -aux',
    'diff -u a b', 'diff -rq a b', 'diff -U5 a b', 'diff --unified=3 a b', 'cmp -s a b',
    'sort -rn file.txt', 'sort -t, -k2,2nr file.txt', "sort -t '\\t' -k 2 file.txt", 'sort -uV file.txt',
    'sort --reverse --key=2 file.txt', 'sort -c file.txt 2>/dev/null', 'uniq -c', 'uniq -c file.txt', 'uniq -f 1 file.txt',
    'uniq -cd file.txt 2>/dev/null', 'cut -d: -f1,3 file.txt', "cut -d ' ' -f 2- file.txt", "tr -d '\\n'", "tr -cs 'a-z' '-'",
    'column -ts, data.csv', 'nl -ba file.txt', 'tac file.txt',
    "jq -r '.a[] | .b' data.json", 'jq -nr --arg name value "\\$name"', 'jq -S . data.json', "jq '{a:1,b:-2}' data.json",
    "yq -r '.a' data.yml", 'yq -o=json . data.yml', 'yq -P . data.yml', 'yq eval -j . data.yml',
    'base64 file.txt', 'base64 -d file.txt', 'base64 -i file.txt', 'base64 -w0 file.txt', 'base64 -Di file.txt',
    'md5 -q file.txt', 'md5sum -c sums.txt', 'sha256sum file.txt', 'cksum file.txt', 'cksum -a sha256 file.txt',
    'curl -fsS https://example.com/', 'curl -sSm10 https://example.com/', 'curl -sI https://example.com/',
    'curl -sH "Accept: application/json" https://example.com/', "curl -sw '%{http_code}' https://example.com/",
    'curl -sXGET https://example.com/', 'curl -s --max-time 5 --retry 2 --compressed https://example.com/',
    'curl https://example.com/a.json | jq -r ".a, \\"x -o y\\""',
    'echo -o anything', 'test -f file.txt', 'cat file.txt | sort -rn | uniq -c | head -5',
  ])('%s', (command) => {
    expect(classifyShellCommand(command, roots, opts)).toBe('auto-approve');
  });
});
