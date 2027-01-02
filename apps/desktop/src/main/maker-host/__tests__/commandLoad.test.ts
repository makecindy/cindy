import { describe, expect, it } from 'vitest';

import { isHeavyCommand } from '../command-load';

describe('isHeavyCommand', () => {
  it.each([
    'cargo test',
    'cd "/path with spaces" && cargo test',
    "cd '/path with spaces' && RUST_LOG=debug cargo build --release",
    'cd /plain/path && pnpm --filter desktop test',
    'pnpm test:unit',
    'pnpm run render',
    'npm run build',
    'pnpm -w test',
    'pnpm -w build',
    'pnpm -r --workspace-concurrency 1 test',
    'pnpm -w exec vitest run',
    'npm -w packages/a test',
    'npm --workspace packages/a run build',
    'yarn --cwd web build',
    'bun --filter web test',
    'yarn typecheck',
    'pnpm exec vitest run src/a.test.ts',
    'npx --yes tsc --noEmit',
    'node scripts/render.mjs --every-frame',
    'node --import tsx scripts/render.ts',
    'node --test',
    'python3 tools/bake.py',
    'python3 -m pytest -q',
    'bash render.sh',
    './cold.sh 3',
    'nohup ./sweep.sh > out.log 2>&1 &',
    'nice -n 10 node a.mjs',
    'timeout 600 node a.mjs',
    "bash -lc 'cd x && make -j8'",
    '/bin/zsh -lc "node a.mjs"',
    'for i in 1 2 3; do node a.mjs $i & done; wait',
    'echo start; (cd game && node check.mjs)',
    'git status && ffmpeg -i a.mov b.mp4',
    'cat <<EOF > a.txt\nhello\nEOF\nnode a.mjs',
    'pnpm lint 2>&1 | tail -20',
    'docker build .',
    'uv run train.py',
    'C:\\tools\\ninja.exe -C out',
  ])('counts %j as heavy', (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it.each([
    'ls -la',
    'git status && git diff',
    'rg -n "cargo test" docs',
    'echo "node a.mjs"',
    'pnpm install',
    'pnpm -w install',
    'pnpm -w add react',
    'npm -w test install',
    'npm view react version',
    'node -e "console.log(1)"',
    'node --version',
    'python3 - <<\'EOF\'\nimport os\nprint("make")\nEOF',
    "cat > run.sh <<'EOF'\nmake all\nnode a.mjs\nEOF",
    'cat scripts/render.mjs | head',
    'sed -n 1,20p build.sh',
    'python3 -m json.tool a.json',
    'bash -n deploy.sh',
    'sleep 30 # then make',
    'pnpm dev',
    'pnpm exec vite',
    'tail -f out.log',
    'tsc --watch',
    'make --version',
    '',
    undefined,
    42,
  ])('does not count %j as heavy', (command) => {
    expect(isHeavyCommand(command)).toBe(false);
  });
});
