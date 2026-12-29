import { describe, expect, it } from 'vitest';
import { extractCommandOutputPathCandidates } from '../commandOutputPaths';

type LongCommandKind = 'oneline' | 'multiline' | 'powershell' | 'powershell-nested-reads' | 'powershell-per-line-writes';

function longCommand(kind: LongCommandKind, count: number): string {
  const paths = Array.from({ length: count }, (_, index) =>
    `'/Users/demo/project/data/dir${index % 97}/segment-${index}/file-${index}.json'`);
  const pad = 'x'.repeat(120);
  if (kind === 'oneline') {
    return `node scripts/collect.js --pad ${pad} --inputs ${paths.map((p) => `${p} --pad ${pad}`).join(' ')} && echo ok > /work/final-report.txt`;
  }
  if (kind === 'multiline') {
    return `cat <<'EOF' | node scripts/collect.js\n${paths.map((p) => `${p} ${pad}`).join('\n')}\nEOF\necho ok > /work/final-report.txt`;
  }
  if (kind === 'powershell-nested-reads') {
    return `Set-Content -Value @(${paths.map((p) => `(Get-Content -Path ${p} ${pad})`).join(', ')}) -Path C:\\work\\final-report.txt`;
  }
  if (kind === 'powershell-per-line-writes') {
    return paths.map((p, index) => `Out-File -FilePath 'C:\\work\\out-${index}.txt' ${pad} ${p}`).join('\n');
  }
  return `Get-ChildItem ${pad} ${paths.map((p) => `${p} ${pad}`).join(' ')} | Out-File -FilePath C:\\work\\final-report.txt`;
}

function expectedOutputs(kind: LongCommandKind, count: number): string[] {
  if (kind === 'powershell-per-line-writes') {
    return Array.from({ length: count }, (_, index) => `C:\\work\\out-${index}.txt`);
  }
  return [kind.startsWith('powershell') ? 'C:\\work\\final-report.txt' : '/work/final-report.txt'];
}

describe('command output path scan cost (#5503)', () => {
  it.each([
    'oneline', 'multiline', 'powershell', 'powershell-nested-reads', 'powershell-per-line-writes',
  ] as const)('stays linear on long %s commands with thousands of candidates', (kind) => {
    const command = longCommand(kind, 7000);
    expect(command.length).toBeGreaterThan(1_000_000);
    const started = performance.now();
    const paths = extractCommandOutputPathCandidates(command);
    const elapsed = performance.now() - started;
    expect(paths).toEqual(expectedOutputs(kind, 7000));
    expect(elapsed).toBeLessThan(2000);
  });

  it('keeps paths inside outer quotes quoted when an inner quote closes first', () => {
    expect(extractCommandOutputPathCandidates(`python -c "print('ok') # > /work/fake.txt"`)).toEqual([]);
    expect(extractCommandOutputPathCandidates(`python -c "print('ok') # > C:\\work\\fake.txt"`)).toEqual([]);
    expect(extractCommandOutputPathCandidates(`node -e "const s = 'a'; fs.writeFileSync('/work/nested.txt', s)"`)).toEqual(['/work/nested.txt']);
    expect(extractCommandOutputPathCandidates(`python -c "print('ok')" > /work/real.txt`)).toEqual(['/work/real.txt']);
  });

  it('keeps explicit-output decisions that end in long whitespace runs', () => {
    const gap = ' '.repeat(300);
    expect(extractCommandOutputPathCandidates(`Out-File${gap}C:\\out\\a.txt`)).toEqual(['C:\\out\\a.txt']);
    expect(extractCommandOutputPathCandidates(`Out-File -FilePath${gap}'C:\\out\\b.txt'`)).toEqual(['C:\\out\\b.txt']);
    expect(extractCommandOutputPathCandidates(`Copy-Item C:\\in\\c.txt -Destination${gap}C:\\out\\c2.txt`)).toEqual(['C:\\out\\c2.txt']);
    expect(extractCommandOutputPathCandidates(`cp -t${gap}/out/ /in/d.txt`)).toEqual(['/out/d.txt']);
    expect(extractCommandOutputPathCandidates(`cp --target-directory=/out/ /in/e.txt`)).toEqual(['/out/e.txt']);
    expect(extractCommandOutputPathCandidates(`Out-File -Encoding utf8${gap}C:\\out\\f.txt`)).toEqual([]);
  });

  it('does not let a nested read switch claim the writer position', () => {
    expect(extractCommandOutputPathCandidates(
      "Set-Content -Value (Get-Content -Path C:\\in\\x.txt) -Path C:\\out\\y.txt",
    )).toEqual(['C:\\out\\y.txt']);
    expect(extractCommandOutputPathCandidates(
      "Set-Content -Value (Get-Content -Path C:\\in\\x.txt) C:\\out\\z.txt",
    )).toEqual([]);
  });

  it('stays linear on long non-whitespace separator-heavy tokens without trailing slashes', () => {
    const dense = Array.from({ length: 15_000 }, (_, i) => `k${i}=v${i}`).join(',');
    const command = `node -e "${dense}" --arg=${dense}/tail && cp src/a.txt out/`;
    const started = performance.now();
    const paths = extractCommandOutputPathCandidates(command);
    const elapsed = performance.now() - started;
    expect(paths).toEqual(['out/a.txt']);
    expect(elapsed).toBeLessThan(500);
  });

  it('matches relative directory token boundaries without backtracking', () => {
    expect(extractCommandOutputPathCandidates('cp src/a.txt out/')).toEqual(['out/a.txt']);
    expect(extractCommandOutputPathCandidates('cp src/a.txt out/?')).toEqual([]);
    expect(extractCommandOutputPathCandidates('cp --target-directory=out/ src/a.txt')).toEqual(['out/a.txt']);
    expect(extractCommandOutputPathCandidates('echo ok > out/')).toEqual(['out/']);
    expect(extractCommandOutputPathCandidates('node gen.js --output=out/sub/')).toEqual(['out/sub/gen.js']);
  });
});
