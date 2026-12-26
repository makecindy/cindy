import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const mobile = join(root, 'apps/mobile');
const sourceSets = { main: 'Debug', test: 'DebugUnitTest', androidTest: 'DebugAndroidTest' };
export const kotlinCompiler = {
  version: '2.2.0',
  sha256: '1adb6f1a5845ba0aa5a59e412e44c8e405236b957de1a9683619f1dca3b16932',
};
const fixtureDependencies = new Map([
  ['agent-activity-android', 'modules/cindy-agent-activity/android/src/main/java/app/cindy/agentactivity/AgentActivityStateModel.kt'],
  ['task-badge-android', 'modules/cindy-chat-notifications/android/src/main/java/app/cindy/notifications/TaskBadgeDelivery.kt'],
  ['selfhost-ota-android', 'plugins/selfhost-ota/android/CindyOtaJournal.kt'],
]);

export function compilationPlan(files) {
  const tasks = new Set();
  const fixtures = new Map();
  const java = [];
  for (const file of files) {
    const module = /^apps\/mobile\/modules\/([\w-]+)\/android\/src\/(main|test|androidTest)\/(?:java|kotlin)\/.+\.kt$/.exec(file);
    if (module) {
      tasks.add(`:${module[1]}:compile${sourceSets[module[2]]}Kotlin`);
      continue;
    }
    if (file === 'apps/mobile/tests/native/reanimated-exit/SubtreeRemovalTest.java') {
      java.push(file);
      continue;
    }
    const fixture = /^apps\/mobile\/scripts\/fixtures\/([\w-]+)\/.+\.kt$/.exec(file)?.[1];
    if (fixtureDependencies.has(fixture)) {
      if (!fixtures.has(fixture)) fixtures.set(fixture, ['apps/mobile/' + fixtureDependencies.get(fixture)]);
      fixtures.get(fixture).push(file);
      continue;
    }
    if (file !== 'apps/mobile/' + fixtureDependencies.get('selfhost-ota-android')) {
      throw new Error(`Missing JVM compilation target for ${file}`);
    }
  }
  if (!tasks.size || !java.length || fixtures.size !== fixtureDependencies.size) {
    throw new Error('Incomplete JVM source inventory');
  }
  return { tasks: [...tasks], fixtures, java };
}

export function kotlinCompilerUrl({ version } = kotlinCompiler) {
  return `https://github.com/JetBrains/kotlin/releases/download/v${version}/kotlin-compiler-${version}.zip`;
}

export function verifyKotlinCompiler(archive, { sha256 } = kotlinCompiler) {
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== sha256) throw new Error(`Kotlin compiler checksum mismatch: ${actual}`);
}

export function compileKotlinFixtures({ fixtures, androidJar, output, run }) {
  const archive = join(output, 'kotlin-compiler.zip');
  run('curl', ['--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
    '--retry', '3', '--max-time', '180', '--output', archive, kotlinCompilerUrl()]);
  verifyKotlinCompiler(readFileSync(archive));
  run('unzip', ['-q', archive, '-d', output]);
  const compiler = join(output, 'kotlinc', 'bin', 'kotlinc');
  for (const [name, files] of fixtures) {
    run(compiler, [...files, '-cp', androidJar, '-d', join(output, name)]);
  }
}

function build() {
  const android = join(mobile, 'android');
  if (process.env.CI !== 'true' || existsSync(android)) throw new Error('Use a fresh CI checkout for CodeQL');
  const sources = execFileSync('git', ['ls-files', '-z', '--', '*.java', '*.kt'], { cwd: root, encoding: 'utf8' });
  const { tasks, fixtures, java } = compilationPlan(sources.split('\0').filter(Boolean));
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error('Android SDK required');
  const platforms = join(sdk, 'platforms');
  const platform = readdirSync(platforms)
    .filter(name => /^android-\d+(?:\.\d+)?$/.test(name) && existsSync(join(platforms, name, 'android.jar')))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!platform) throw new Error('Android SDK platform required');
  const output = mkdtempSync(join(tmpdir(), 'codeql-jvm-'));
  const env = { ...process.env, EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1', NODE_ENV: 'development' };
  const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  run('javac', ['-d', output, ...java]);
  compileKotlinFixtures({ fixtures, androidJar: join(platforms, platform, 'android.jar'), output, run });
  const { packageManager } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const pnpm = ['exec', '--yes', '--package=' + packageManager.split('+')[0], '--', 'pnpm'];
  run('npm', [...pnpm, '--filter', 'mobile...', 'install', '--frozen-lockfile', '--ignore-scripts']);
  run('npm', [...pnpm, '--dir', 'apps/mobile', 'exec', 'expo', 'prebuild', '--platform', 'android', '--no-install']);
  run('./gradlew', [
    '--no-daemon', '--no-build-cache', '--no-configuration-cache', '--max-workers=2',
    '-Pkotlin.incremental=false', '-Pkotlin.compiler.execution.strategy=in-process',
    '-PreactNativeArchitectures=x86_64', '-x', ':cindy-agent-net:buildAgentNetRust',
    ...tasks,
  ], android);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
