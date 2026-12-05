#!/usr/bin/env node
/**
 * Repeatable internal benchmark for Realtime Voice Conductor models.
 *
 * Drives the exact production RealtimeVoiceSession, RealtimeProtocolAdapter,
 * nativeVoiceCallInstructions, and matchesVoiceTaskQuery across 12 realistic
 * orchestration & voice-UX scenarios (S1–S12), optional S0 protocol capability
 * probing (`--probe`), optional audio-input VAD pause resilience (`--audio-input`),
 * multi-run stability (`--runs N`), P50/P95 TTFB, and modality token/cost estimates.
 *
 * Modes:
 *   1. Offline loopback dry-run (default, 0 API calls, <1s):
 *        pnpm benchmark:voice-conductor [--target companion|session] [--probe] [--audio-input]
 *   2. Live direct endpoint (OpenAI / Gateway / Qwen / GLM / Gemini Live):
 *        CINDY_REALTIME_BASE_URL="https://api.openai.com/v1" \
 *        CINDY_REALTIME_API_KEY="<key>" \
 *        pnpm benchmark:voice-conductor --live --models gpt-realtime-mini@marin,gpt-realtime@cedar
 *   3. Live Cindy Gateway via isolated Desktop dev sandbox (--cdp):
 *        CINDY_VOICE_BENCHMARK_IPC=1 XDT_CDP_PORT=9247 \
 *          pnpm restart:desktop:remote --region=global --isolated=@worktree
 *        pnpm benchmark:voice-conductor --cdp --cdp-port 9247 --runs 3 --probe \
 *          --models cindy/realtime@marin,cindy/realtime-beta@longanqian_v3.1
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_GEMINI_LIVE_VOICE,
  DEFAULT_GEMINI_LIVE_WS_URL,
  extractPcm16FromWavOrRaw,
  formatVoiceConductorMarkdown,
  formatVoiceConductorTerminal,
  runOfflineVoiceConductorBenchmark,
  runVoiceConductorBenchmark,
} from '../apps/desktop/src/main/voice-conversation/benchmark/index.ts';
import {
  realtimeHeaders,
  realtimeSocketUrl,
} from '../apps/desktop/src/main/voice-conversation/realtimeProtocol.ts';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
} from '../apps/desktop/src/shared/realtimeVoice.ts';

function printHelp() {
  console.log(`Usage:
  pnpm benchmark:voice-conductor [options]

Modes:
  --offline                    Run deterministic loopback benchmark (default, 0 network calls)
  --live                       Run against a direct Realtime WebSocket/API endpoint
  --cdp                        Run against a running isolated Desktop dev instance (authenticated Gateway)
  --gateway                    Treat an explicit --live endpoint as Cindy AI Gateway (OpenAI Realtime only)

Options:
  --models <m1[@v1],m2[@v2]>   Comma-separated model IDs with optional per-model @voice suffix
                               (e.g. cindy/realtime@marin,cindy/realtime:qwen@longanqian_v3.1)
  --protocol <proto>           openai-realtime | qwen-audio-realtime | glm-realtime | gemini-live (default: openai-realtime)
  --thinking-level <lvl>       Gemini Live thinking level: minimal | low | medium | high
  --thinking-levels <l1,l2>    Sweep multiple Gemini Live thinking levels (e.g. minimal,low,high)
  --voice <voice>              Default realtime voice ID (default: cedar, or ${DEFAULT_GEMINI_LIVE_VOICE} for gemini-live)
  --target <kind>              companion | session (default: companion)
  --scenarios <S1,S3,...>      Run only a subset of scenario IDs (S1–S12, H1–H5)
  --core-only                  Run only core scenarios (S1–S12), excluding held-out H1–H5
  --held-out-only              Run only held-out generalization scenarios (H1–H5)
  --runs <N>                   Repeat N runs per model (1..10) for multi-run stability & P50/P95
  --probe                      Run S0 pre-flight protocol compatibility probe (noise_reduction, role=system, delete, greeting)
  --audio-input [synthetic|path]
                               Run audio-input server VAD pause resilience probe (default synthetic bursts, or 16 kHz PCM16 WAV/PCM file)
  --base-url <url>             API base URL for --live (or CINDY_REALTIME_BASE_URL)
  --url <wss://...>            Explicit single-model WebSocket URL for --live (or CINDY_REALTIME_URL)
  --api-key <key>              API key for --live (or CINDY_REALTIME_API_KEY / GEMINI_API_KEY)
  --cdp-port <port>            CDP port for --cdp (default: 9247, or XDT_CDP_PORT)
  --out <path.json>            Write full structured JSON report to file
  --md <path.md>               Write Markdown comparison report to file
  --json                       Print raw JSON report to stdout
  --no-fail                    Exit 0 even if one or more scenarios fail
  -h, --help                   Show this help`);
}

function splitModelVoiceSpec(rawSpec, defaultVoice) {
  const trimmed = rawSpec.trim();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    return {
      modelId: trimmed.slice(0, atIdx).trim(),
      voice: trimmed.slice(atIdx + 1).trim(),
    };
  }
  return { modelId: trimmed, voice: defaultVoice };
}

function parseArgs(argv) {
  const args = {
    mode: 'offline',
    gateway: false,
    models: [],
    protocol: 'openai-realtime',
    thinkingLevels: [],
    voice: '',
    target: 'companion',
    scenarios: [],
    split: 'all',
    coreOnly: false,
    heldOutOnly: false,
    runs: 1,
    probe: false,
    audioInput: '',
    baseUrl: process.env.CINDY_REALTIME_BASE_URL ?? '',
    url: process.env.CINDY_REALTIME_URL ?? '',
    apiKey: process.env.CINDY_REALTIME_API_KEY ?? '',
    cdpPort: Number(process.env.XDT_CDP_PORT ?? 9247),
    outJson: '',
    outMd: '',
    printJson: false,
    noFail: false,
  };

  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--offline') args.mode = 'offline';
    else if (flag === '--live') args.mode = 'live';
    else if (flag === '--cdp') args.mode = 'cdp';
    else if (flag === '--gateway') args.gateway = true;
    else if (flag === '--models') {
      args.models = (argv[++i] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (flag === '--protocol') args.protocol = argv[++i] ?? args.protocol;
    else if (flag === '--thinking-level' || flag === '--thinking-levels') {
      args.thinkingLevels.push(
        ...(argv[++i] ?? '')
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
    } else if (flag === '--voice') args.voice = argv[++i] ?? args.voice;
    else if (flag === '--target') args.target = argv[++i] ?? args.target;
    else if (flag === '--scenarios') {
      args.scenarios = (argv[++i] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (flag === '--core-only') {
      args.coreOnly = true;
      args.split = 'core';
    } else if (flag === '--held-out-only') {
      args.heldOutOnly = true;
      args.split = 'held-out';
    } else if (flag === '--runs') {
      const n = Number(argv[++i] ?? 1);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        console.error(`Invalid --runs "${n}"; expected an integer 1..10.`);
        process.exit(2);
      }
      args.runs = n;
    } else if (flag === '--probe') args.probe = true;
    else if (flag === '--audio-input') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        args.audioInput = argv[++i];
      } else {
        args.audioInput = 'synthetic';
      }
    } else if (flag === '--base-url') args.baseUrl = argv[++i] ?? '';
    else if (flag === '--url') args.url = argv[++i] ?? '';
    else if (flag === '--api-key') args.apiKey = argv[++i] ?? '';
    else if (flag === '--cdp-port') args.cdpPort = Number(argv[++i] ?? args.cdpPort);
    else if (flag === '--out') args.outJson = argv[++i] ?? '';
    else if (flag === '--md') args.outMd = argv[++i] ?? '';
    else if (flag === '--json') args.printJson = true;
    else if (flag === '--no-fail') args.noFail = true;
    else if (flag === '-h' || flag === '--help') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${flag}`);
      process.exit(2);
    }
  }

  if (args.coreOnly && args.heldOutOnly) {
    console.error('--core-only and --held-out-only cannot be used together.');
    process.exit(2);
  }
  if (args.target !== 'companion' && args.target !== 'session') {
    console.error(`Invalid --target "${args.target}"; expected "companion" or "session".`);
    process.exit(2);
  }
  if (
    !['openai-realtime', 'qwen-audio-realtime', 'glm-realtime', 'gemini-live'].includes(
      args.protocol,
    )
  ) {
    console.error(`Invalid --protocol "${args.protocol}".`);
    process.exit(2);
  }
  if (args.gateway && (args.mode !== 'live' || args.protocol !== 'openai-realtime')) {
    console.error('--gateway requires --live with the openai-realtime protocol.');
    process.exit(2);
  }
  const validLevels = new Set(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);
  for (const lvl of args.thinkingLevels) {
    if (!validLevels.has(lvl)) {
      console.error(`Invalid --thinking-level "${lvl}"; expected minimal|low|medium|high.`);
      process.exit(2);
    }
  }
  if (!args.voice) {
    args.voice = args.protocol === 'gemini-live' ? DEFAULT_GEMINI_LIVE_VOICE : 'cedar';
  }
  if (!args.apiKey && args.protocol === 'gemini-live') {
    args.apiKey = process.env.GEMINI_API_KEY ?? '';
  }
  return args;
}

async function resolveAudioVadOption(audioInput) {
  if (!audioInput) return undefined;
  if (audioInput === 'synthetic') return true;
  const raw = await fs.readFile(path.resolve(audioInput));
  const speechBurstPcm16 = extractPcm16FromWavOrRaw(raw);
  return { speechBurstPcm16 };
}

async function runViaCdp(args) {
  if (args.audioInput && args.audioInput !== 'synthetic') {
    throw new Error(
      `--cdp --audio-input only supports synthetic bursts (local file "${args.audioInput}" is supported in --live and --offline modes).`,
    );
  }
  const models = args.models.length
    ? args.models
    : [CINDY_REALTIME_MODEL_ID, CINDY_REALTIME_PRO_MODEL_ID];
  const res = await fetch(`http://127.0.0.1:${args.cdpPort}/json/list`);
  if (!res.ok) {
    throw new Error(`Unable to query CDP on 127.0.0.1:${args.cdpPort} (HTTP ${res.status})`);
  }
  const targets = await res.json();
  const mainPage = targets.find(
    (t) =>
      t.type === 'page' &&
      typeof t.url === 'string' &&
      t.url.includes('localhost:') &&
      !t.url.includes('sidebarWindow') &&
      !t.url.includes('resourceUsageWindow') &&
      !t.url.includes('secondaryWindow') &&
      !t.url.includes('deviceTerminal') &&
      !t.url.includes('view=voice-input-overlay') &&
      !t.url.includes('mode=files') &&
      !t.url.includes('mode=direct'),
  );
  if (!mainPage?.webSocketDebuggerUrl) {
    throw new Error(
      `No main Cindy renderer page found on CDP port ${args.cdpPort}. Start isolated dev with: CINDY_VOICE_BENCHMARK_IPC=1 XDT_CDP_PORT=${args.cdpPort} pnpm restart:desktop:remote --region=global --isolated=@worktree`,
    );
  }

  const ws = new WebSocket(mainPage.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  const cdpCall = (method, params) =>
    new Promise((resolve, reject) => {
      const id = Math.floor(Math.random() * 1e9);
      const cleanup = () => {
        ws.removeEventListener('message', onMsg);
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('error', onErr);
      };
      const onMsg = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) {
          cleanup();
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error('CDP WebSocket closed before response arrived'));
      };
      const onErr = () => {
        cleanup();
        reject(new Error('CDP WebSocket error'));
      };
      ws.addEventListener('message', onMsg);
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onErr);
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    const payload = {
      models,
      voice: args.voice,
      targetKind: args.target,
      ...(args.scenarios.length ? { scenarioIds: args.scenarios } : {}),
      ...(args.split !== 'all' ? { split: args.split } : {}),
      ...(args.runs > 1 ? { runs: args.runs } : {}),
      ...(args.probe ? { probeProtocol: true } : {}),
      ...(args.audioInput ? { audioVad: true } : {}),
    };
    const evaluated = await cdpCall('Runtime.evaluate', {
      expression: `(async () => {
        const vc = window.electronAPI?.voiceConversation;
        if (typeof vc?.runVoiceConductorBenchmark !== 'function') {
          throw new Error('voiceConversation.runVoiceConductorBenchmark is unavailable in renderer');
        }
        return vc.runVoiceConductorBenchmark(${JSON.stringify(payload)});
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evaluated.exceptionDetails) {
      const msg =
        evaluated.exceptionDetails.exception?.description ||
        evaluated.exceptionDetails.text ||
        'CDP evaluation failed';
      throw new Error(msg);
    }
    return evaluated.result.value;
  } finally {
    ws.close();
  }
}

async function runLiveDirect(args) {
  const audioVad = await resolveAudioVadOption(args.audioInput);
  if (args.protocol === 'gemini-live') {
    const rawModels = args.models.length ? args.models : ['gemini-4-live'];
    if (!args.apiKey) {
      console.error('Missing --api-key or GEMINI_API_KEY for --protocol gemini-live.');
      process.exit(2);
    }
    const wsUrl = args.url || DEFAULT_GEMINI_LIVE_WS_URL;
    const levels = args.thinkingLevels.length ? args.thinkingLevels : [undefined];
    const headers = { 'x-goog-api-key': args.apiKey };
    const targets = [];
    for (const rawSpec of rawModels) {
      const { modelId, voice } = splitModelVoiceSpec(rawSpec, args.voice);
      for (const thinkingLevel of levels) {
        targets.push({
          modelId,
          ...(thinkingLevel ? { label: `${modelId} (${thinkingLevel})`, thinkingLevel } : {}),
          voice,
          protocol: 'gemini-live',
          resolveConnection: () => ({
            url: wsUrl,
            headers,
            protocol: 'gemini-live',
          }),
        });
      }
    }
    return runVoiceConductorBenchmark({
      mode: 'live',
      targetKind: args.target,
      scenarioIds: args.scenarios.length ? args.scenarios : undefined,
      split: args.split,
      runs: args.runs,
      probeProtocol: args.probe,
      audioVad,
      models: targets,
    });
  }

  const rawModels = args.models.length
    ? args.models
    : [CINDY_REALTIME_MODEL_ID, CINDY_REALTIME_PRO_MODEL_ID];
  if (!args.apiKey) {
    console.error('Missing --api-key or CINDY_REALTIME_API_KEY for --live mode.');
    process.exit(2);
  }
  if (!args.url && !args.baseUrl) {
    console.error('Missing --base-url (CINDY_REALTIME_BASE_URL) or --url (CINDY_REALTIME_URL) for --live mode.');
    process.exit(2);
  }
  if (args.url && rawModels.length > 1) {
    console.error('--url targets a single socket URL; use --base-url to benchmark multiple --models.');
    process.exit(2);
  }

  const headers = realtimeHeaders(args.apiKey);
  const targets = rawModels.map((rawSpec) => {
    const { modelId, voice } = splitModelVoiceSpec(rawSpec, args.voice);
    return {
      modelId,
      voice,
      protocol: args.protocol,
      resolveConnection: () => ({
        url: args.url
          ? args.url
          : realtimeSocketUrl(new URL(args.baseUrl), modelId, args.protocol),
        headers,
        protocol: args.protocol,
        ...(args.gateway ? {
          diagnostics: { provider: 'xd', requestedModel: 'custom', credentialSource: 'gateway' },
        } : {}),
      }),
    };
  });

  return runVoiceConductorBenchmark({
    mode: 'live',
    targetKind: args.target,
    scenarioIds: args.scenarios.length ? args.scenarios : undefined,
    runs: args.runs,
    probeProtocol: args.probe,
    audioVad,
    models: targets,
  });
}

async function main() {
  const args = parseArgs(process.argv);
  let report;
  if (args.mode === 'offline') {
    const audioVad = await resolveAudioVadOption(args.audioInput);
    report = await runOfflineVoiceConductorBenchmark({
      targetKind: args.target,
      scenarioIds: args.scenarios.length ? args.scenarios : undefined,
      split: args.split,
      runs: args.runs,
      probeProtocol: args.probe,
      audioVad,
    });
  } else if (args.mode === 'cdp') {
    report = await runViaCdp(args);
  } else {
    report = await runLiveDirect(args);
  }

  if (args.outJson) {
    await fs.mkdir(path.dirname(path.resolve(args.outJson)), { recursive: true });
    await fs.writeFile(args.outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (args.outMd) {
    await fs.mkdir(path.dirname(path.resolve(args.outMd)), { recursive: true });
    await fs.writeFile(args.outMd, formatVoiceConductorMarkdown(report), 'utf8');
  }

  if (args.printJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatVoiceConductorTerminal(report));
    if (args.outJson) console.log(`JSON report saved to: ${args.outJson}`);
    if (args.outMd) console.log(`Markdown report saved to: ${args.outMd}`);
  }

  const totalFailed = report.models.reduce((sum, m) => sum + m.failed, 0);
  const vadFailed = report.models.reduce(
    (sum, m) => sum + (m.audioVad ? m.audioVad.total - m.audioVad.passed : 0),
    0,
  );
  if ((totalFailed > 0 || vadFailed > 0) && !args.noFail) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
