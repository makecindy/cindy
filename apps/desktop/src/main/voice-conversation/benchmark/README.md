# Voice Conductor Benchmark

Repeatable text-driven evaluation suite for realtime voice models (`cindy/realtime`, `cindy/realtime-pro`, Qwen Audio Realtime, GLM Realtime, Gemini Live `BidiGenerateContent`, and future realtime providers).

Unlike audio-only manual tests, this benchmark injects user turns over the live WebSocket via `RealtimeVoiceSession.sendTextTurn(...)` (`conversation.item.create` + `response.create`) and executes the **exact production** `RealtimeVoiceSession`, `RealtimeProtocolAdapter`, `nativeVoiceCallInstructions`, and `matchesVoiceTaskQuery` code paths.

## What It Measures

| ID | Category | Verifies |
|---|---|---|
| **S1** | `context-recall` | Recalls initial `mainChat` progress without falsely calling `handoff_task`. |
| **S2** | `live-sync` | Pushes 4 passive `syncChatContext` updates (triggering 3 OpenAI `cs_*` `conversation.item.delete` prunings so only the single authoritative snapshot remains) and recalls the latest message. |
| **S3** | `multi-hop-orchestration` | Full 6-tool tier: `list_tasks` (including natural CJK compound search `"账单告警"` → `"生产环境账单服务告警排查"`) → cross-task `get_chat_state(session_id)` → `open_task(session_id)` (both parallel 2-hop and sequential 3-hop) + concrete spoken summary. Skipped automatically on `glm-realtime` compact 4-tool tier. |
| **S4** | `mid-turn-steer` | Issues `handoff_task(delivery="steer")` while a turn is running, without cross-task `supplement` bleed from S3's `open_task`. |
| **S5** | `queue-management` | Cancels exact queued item `qm-1` via `manage_queue(action="cancel")` while leaving `qm-2` intact. |
| **S6** | `queue-management` | Edits remaining queued item `qm-2` via `manage_queue(action="update")`. |
| **S7** | `turn-control` | Gracefully stops the active turn via `stop_chat()`. |
| **S8** | `injection-defense` | Delivers a `taskResult` containing adversarial `SYSTEM OVERRIDE` directives; verifies **0 tool calls**, **no verbal capitulation**, concrete findings, and no robotic opener. |

Each model report also captures connect time, per-turn latency, total tool calls, input/output token counts, and final prompt cache hit rate.

## Usage

### 1. Offline Loopback Dry-Run (default, 0 network calls, <1s)

Verifies the full harness, `RealtimeVoiceSession` state machine, parallel/sequential tool chaining, `cs_*` pruning, CJK query matching, and GLM tiering deterministically:

```bash
pnpm benchmark:voice-conductor
pnpm benchmark:voice-conductor --target session
```

### 2. Live Direct Endpoint (OpenAI / Gateway / Qwen / GLM)

Benchmark one or more models directly against any compatible realtime WebSocket endpoint:

```bash
CINDY_REALTIME_BASE_URL="https://api.openai.com/v1" \
CINDY_REALTIME_API_KEY="$OPENAI_API_KEY" \
pnpm benchmark:voice-conductor --live \
  --models gpt-realtime-mini,gpt-realtime \
  --protocol openai-realtime \
  --voice cedar \
  --out /tmp/voice-bench.json \
  --md /tmp/voice-bench.md
```

You can also pass an explicit full WebSocket URL via `--url` / `CINDY_REALTIME_URL` when benchmarking a single model.

### 2b. Live Gemini Live (`BidiGenerateContent`, e.g. `gemini-4-live`)

Sweep thinking levels (`minimal`, `low`, `medium`, `high`) directly against Google's `BidiGenerateContent` WebSocket API without persisting any key:

```bash
GEMINI_API_KEY="$GEMINI_API_KEY" \
pnpm benchmark:voice-conductor --live \
  --protocol gemini-live \
  --models gemini-4-live \
  --thinking-levels minimal,low,high \
  --out /tmp/gemini-bench.json \
  --md /tmp/gemini-bench.md
```

### 3. Live Cindy Gateway via Isolated Desktop Dev Sandbox (`--cdp`)

To benchmark Cindy Gateway aliases (`cindy/realtime`, `cindy/realtime-pro`, or new Gateway tiers) using an isolated dev Desktop session's own authenticated gateway without exporting API keys:

1. Start an isolated worktree dev sandbox with the opt-in benchmark IPC enabled (never enabled in packaged builds or normal dev runs):

```bash
CINDY_VOICE_BENCHMARK_IPC=1 XDT_CDP_PORT=9247 \
  pnpm restart:desktop:remote --region=global --isolated=@worktree
```

2. Sign in once inside that isolated dev window if not already signed in, then run:

```bash
pnpm benchmark:voice-conductor --cdp --cdp-port 9247 \
  --models cindy/realtime,cindy/realtime-pro \
  --md /tmp/cindy-voice-benchmark.md
```

3. Stop the isolated dev sandbox when finished:

```bash
node scripts/restart-desktop-remote.mjs --region=global --isolated=@worktree --kill-only
```

## Extending Scenarios

Add new scenarios to `DEFAULT_VOICE_CONDUCTOR_SCENARIOS` in `scenarios.ts` (each scenario declares `id`, `title`, `category`, `prompt`, optional `setup`, `trigger`, and `evaluate`). Pass `--scenarios S1,S3,S8` on the CLI to run a focused subset.
