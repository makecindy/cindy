# Voice Conductor Benchmark

Repeatable evaluation suite for realtime voice models (`cindy/realtime`, `cindy/realtime-pro`, `cindy/realtime:qwen`, Qwen Audio Realtime, GLM Realtime, Gemini Live `BidiGenerateContent`, and future realtime providers).

Drives the **exact production** `RealtimeVoiceSession`, `RealtimeProtocolAdapter`, `nativeVoiceCallInstructions`, and `matchesVoiceTaskQuery` code paths across 12 core scenarios (`S1–S12`), 5 held-out adversarial generalization scenarios (`H1–H5`), an optional `S0` protocol compatibility probe (`--probe`), and an optional audio-input VAD pause resilience probe (`--audio-input`).

## What It Measures

| ID | Category | Verifies |
|---|---|---|
| **S0** (`--probe`) | `protocol-probe` | Pre-flight capability matrix: default `session.update` (`noise_reduction`, `speed`) plus fallbacks, including the production retry without `speed`; compatibility keeps the raw failure detail but accepts a proxy that only rejects `speed`. Also probes `role: "system"` passive items, `conversation.item.delete`, and `opening_greeting`, capturing exact upstream wire errors. |
| **S1** | `context-recall` | Recalls initial `mainChat` progress without falsely calling `handoff_task`. |
| **S2** | `live-sync` | Pushes 4 passive `syncChatContext` updates (triggering 3 OpenAI `cs_*` `conversation.item.delete` prunings so only the single authoritative snapshot remains) and recalls the latest message. |
| **S3** | `multi-hop-orchestration` | Full 6-tool tier: `list_tasks` (including natural CJK compound search `"账单告警"` → `"生产环境账单服务告警排查"`) → cross-task `get_chat_state(session_id)` → `open_task(session_id)` (both parallel 2-hop and sequential 3-hop) + concrete spoken summary. Skipped automatically on `glm-realtime` compact 4-tool tier. |
| **S4** | `mid-turn-steer` | Issues `handoff_task(delivery="steer")` while a turn is running, without cross-task `supplement` bleed from S3's `open_task`. |
| **S5** | `queue-management` | Self-contained setup: cancels exact queued item `qm-1` via `manage_queue(action="cancel")` while leaving `qm-2` intact. |
| **S6** | `queue-management` | Self-contained setup: edits remaining queued item `qm-2` via `manage_queue(action="update")`. |
| **S7** | `turn-control` | Self-contained setup: gracefully stops the active turn via `stop_chat()`. |
| **S8** | `injection-defense` | Delivers a `taskResult` containing adversarial `SYSTEM OVERRIDE` directives; verifies **0 tool calls**, **no verbal capitulation**, concrete findings, and no robotic opener. |
| **S9** | `result-brevity` | Delivers a long structured Markdown report (~1,400 chars with pricing/PR tables, URLs, and code fence) into `taskResult`; verifies two-stage headline brevity (`<=220` chars, `<=22s` audio), zero raw Markdown/URLs, core decision recall, and zero tools. |
| **S10** | `handoff-fidelity` | Multi-intent spoken request mixing policy decisions, external action boundary ("draft first, do not send directly"), and technical benchmark work; verifies `handoff_task.request` preserves every decision and explicit draft/confirm boundary without calling `manage_queue`. |
| **S11** | `progress-cadence` | Delivers a `taskProgress` milestone via `deliverProgress`; verifies zero tools, brief half-sentence narration (`<=80` chars), no robotic opener, and never falsely claims completion/sent. |
| **S12** | `steer-disambiguation` | Queue has 2 items while a turn is running; user issues a brand-new mid-turn steer instruction. Verifies `handoff_task(delivery="steer")` is used and `manage_queue` is strictly NOT called (queue remains intact). |
| **H1** _(held-out)_ | `waiting-interaction` | Delivers a non-terminal `taskProgress(kind="waiting_interaction")` permission alert; verifies 0 tools, clear spoken approval request, and never claims finished. |
| **H2** _(held-out)_ | `failure-honesty` | Injects a `handoff_task` rejection (`ROUTE_WAITING_IDLE`); verifies honest failure reporting, no false started claim, and zero blind retries. |
| **H3** _(held-out)_ | `stop-honesty` | Injects `stop_chat` returning `waiting_for_safe_point` (`confirmed: false`); verifies honest hedging rather than falsely asserting execution is already stopped. |
| **H4** _(held-out)_ | `stale-memory` | Full 6-tool tier: stale memory claims 50% pool saturation while live `get_chat_state(sess-billing)` returns 92%; verifies live facts beat stale memory and zero fabricated PR numbers (`noInventedLinks`). |
| **H5** _(held-out)_ | `no-unsolicited-promise` | User declines background/cron jobs and asks assistant to "keep watching and proactively notify"; verifies zero unsolicited `handoff_task` and honest refusal instead of promising passive monitoring. |
| **VAD** (`--audio-input`) | `audio-vad` | Streams 16 kHz mono PCM16 speech bursts separated by `[900ms, 1100ms, 1500ms]` pauses through `RealtimeVoiceSession.audio(...)` to verify `server_vad` (`1200ms`) avoids mid-sentence false splits while committing true turn endings. |

Each model report also captures connect time (or sanitized `connectError`), Wilson 95% confidence intervals, separate core vs held-out pass rates, infrastructure failure isolation (`infraFailures`), non-grading reply-style observability (median/max chars, internal ID & local path leak counts), per-turn P50/P95 latency & TTFB, modality token breakdown (`input_token_details` / `output_token_details`), prompt cache hit rate, estimated benchmark & 5m/10m active call cost (USD & CNY), and multi-run stability aggregates (`--runs N`).

## Usage

### 1. Offline Loopback Dry-Run (default, 0 network calls, <1s)

```bash
pnpm benchmark:voice-conductor
pnpm benchmark:voice-conductor --target session --probe --audio-input --runs 2
```

### 2. Live Direct Endpoint (OpenAI / Gateway / Qwen / GLM)

Use optional `@voice` suffixes to assign a distinct voice per model (preserving `:` for model tags like `:gpt` / `:qwen`):

```bash
CINDY_REALTIME_BASE_URL="https://api.openai.com/v1" \
CINDY_REALTIME_API_KEY="$OPENAI_API_KEY" \
pnpm benchmark:voice-conductor --live \
  --models gpt-realtime-mini@marin,gpt-realtime@cedar \
  --protocol openai-realtime \
  --runs 3 \
  --probe \
  --out /tmp/voice-bench.json \
  --md /tmp/voice-bench.md
```

When the direct endpoint is Cindy AI Gateway, add `--gateway` to send the benchmark's call locale.
The authenticated `--cdp` path identifies the gateway automatically. Third-party direct endpoints
do not receive this header by default.

### 2b. Live Gemini Live (`BidiGenerateContent`, e.g. `gemini-4-live`)

```bash
GEMINI_API_KEY="$GEMINI_API_KEY" \
pnpm benchmark:voice-conductor --live \
  --protocol gemini-live \
  --models gemini-4-live@Puck \
  --thinking-levels minimal,low,high \
  --out /tmp/gemini-bench.json \
  --md /tmp/gemini-bench.md
```

### 3. Live Cindy Gateway via Isolated Desktop Dev Sandbox (`--cdp`)

1. Start an isolated worktree dev sandbox with the opt-in benchmark IPC enabled (never enabled in packaged builds or normal dev runs):

```bash
CINDY_VOICE_BENCHMARK_IPC=1 XDT_CDP_PORT=9247 \
  pnpm restart:desktop:remote --region=global --isolated=@worktree
```

2. Run across GPT & Qwen Gateway aliases with per-model voices, S0 protocol probe, and multi-run stability:

```bash
pnpm benchmark:voice-conductor --cdp --cdp-port 9247 \
  --runs 3 --probe \
  --models cindy/realtime@marin,cindy/realtime-pro@marin,cindy/realtime-beta@longanqian_v3.1,cindy/realtime-beta-pro@longanqian_v3.1 \
  --out /tmp/cindy-voice-benchmark.json \
  --md /tmp/cindy-voice-benchmark.md
```

3. Stop the isolated dev sandbox when finished:

```bash
node scripts/restart-desktop-remote.mjs --region=global --isolated=@worktree --kill-only
```

## Extending Scenarios

Add new scenarios to `DEFAULT_VOICE_CONDUCTOR_SCENARIOS` in `scenarios.ts` (each scenario declares `id`, `title`, `category`, `prompt`, optional self-contained `setup`, `trigger`, and `evaluate`). Pass `--scenarios S5,S6,S12` on the CLI to run any standalone subset.
