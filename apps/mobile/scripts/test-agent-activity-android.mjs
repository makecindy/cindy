#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compiler = process.env.CINDY_BADGE_TEST_KOTLINC;
const jdk = process.env.CINDY_BADGE_TEST_JDK_HOME;
const json = process.env.CINDY_BADGE_TEST_JSON_JAR;
if (!compiler || !jdk || !json) {
  throw new Error('Provide CINDY_BADGE_TEST_KOTLINC, CINDY_BADGE_TEST_JDK_HOME and CINDY_BADGE_TEST_JSON_JAR');
}
const directory = mkdtempSync(join(tmpdir(), 'cindy-agent-activity-test-'));
const started = performance.now();
try {
  const fixtures = join(mobile, 'scripts/fixtures/agent-activity-android');
  const jar = join(directory, 'agent-activity.jar');
  execFileSync(
    compiler,
    [
      join(mobile, 'modules/cindy-agent-activity/android/src/main/java/app/cindy/agentactivity/AgentActivityStateModel.kt'),
      ...readdirSync(fixtures).filter((file) => file.endsWith('.kt')).map((file) => join(fixtures, file)),
      '-cp',
      json,
      '-include-runtime',
      '-d',
      jar,
    ],
    { env: { ...process.env, JAVA_HOME: jdk }, stdio: 'inherit' },
  );
  execFileSync(
    join(jdk, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    ['-cp', jar + delimiter + json, 'app.cindy.agentactivity.AgentActivityFixtureKt'],
    { stdio: 'inherit' },
  );
  console.log(`Native compile and regression: ${((performance.now() - started) / 1000).toFixed(2)}s`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
