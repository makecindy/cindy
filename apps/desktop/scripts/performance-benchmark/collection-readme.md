# Collection-only observations

The `collection-v1` data contract lives in `@cindy/maker-shared/performance-observation`.
It has no Node, Electron, React or Expo dependencies. Producers inject an optional sink.
Every numeric measurement carries a unit and status; unavailable values remain null with
a reason. Operation and attempt IDs are present only when supplied by the observed path.
Clock domains are never subtracted from one another. Per-file sequence checks do not
claim continuity between rotating files without a producer continuity manifest.

`collection-capabilities.json` retains all 15 capability requirements.
`collection-scenarios.json` registers all 38 historical issue trigger requirements in
addition to the unchanged 71 suite scenes. These registrations are not executed loads:
`collection-coverage.mjs` only marks a trigger verified with an explicit evidence receipt.
Long soaks, costly model calls and native device workloads require separate execution.

The suite writes `collection.json` and `collection.html` alongside its legacy facts,
fields and reports. `collection-field-definitions.mjs` is the machine-readable field
ledger. Missing rows remain here even when a legacy presentation uses `when-observed`.
No new health score, threshold, notification or automatic diagnosis is introduced.
The runtime `collector-manifest.json` is separate from source availability in run-lock.

## Explicit handoff

`node collection-ingest.mjs REQUEST.json` accepts `{source,files,out,runId}`. It copies
only explicitly named JSONL/NDJSON and collector manifests into a new output directory,
retains exact bytes and SHA-256, then scans every record. The request must identify the
actual run; a mismatched record is retained in originals and rejected from attribution.
Do not point this tool at a live account's general logs. The scanner reads the full
input and hashes each file; retained examples carry physical source line locators.
Full scanning is separate from complete aggregation: measurement series are bounded
at 4096; attribute fragments use at most 256 files and 64 MiB. After a rejected
attribute spill, the scanner keeps the existing bounded inline rows and counts every
omitted contribution without repeatedly serializing the same full map. Any omitted
aggregates keep `aggregation.complete=false`; omission counts are contributions,
not unique fields or lost raw records. A full-run summary may therefore require
separate scoped analysis of retained originals. Do not merge process instances,
clock domains, units, tiers or authorized windows merely to fit the summary budget.
Likewise, a complete retained-byte handoff does not imply an eviction-free lifecycle:
retention evictions and transition leftovers remain independent incomplete evidence.

Native reconstruction is a separate observation boundary from compaction or a
diagnostic re-projection. `real-usage/reconstruction.mjs` only reads an existing,
verified candidate's native transcript and `.reconstruct.ndjson` sidecar. It joins
one compaction entry through its user ancestor to an accepted assistant physical
line/hash and Desktop attempt. Same-process nanosecond endpoints must form one
successful pair; duplicate, absent, failed or reversed pairs remain null. Reads are
metadata-only: native records must match the fixed key whitelist, known trigger/status
enums and opaque IDs without paths. Invalid and failed pairs return no raw native text.
Successful records preserve only the validated original metadata record. Reads are
bounded to 32 MiB history, 4 MiB sidecar and 100000 physical lines; changing files
and exhausted budgets never yield partial measurements. Valid zero is retained.
The E3 field ledger keeps missing rows, and reconstruction status is not HTTP status.
This reader does not install, patch, rebuild or start a native runtime. Candidates
without verified endpoints remain blocked; historical observed candidates do not
upgrade the current run or establish equivalence with the official runtime.

`node collection-coverage.mjs COORDINATION_DIRECTORY OUTPUT.json` combines delivered
group results (or explicitly incomplete status snapshots). Fixture, real-path, package
and platform evidence remain separate. An absent group result remains unverified.

## Build adapter

`node build-observation.mjs OUTPUT -- EXECUTABLE ARGS...` wraps an explicitly requested
Forge, Vite, Swift or other development command. It records PID+OS creation time, parent
tree, cumulative CPU, working set, platform I/O, start/exit and observer cost. Windows
I/O is process transfer bytes; Linux uses `/proc` physical byte counters; macOS I/O is
unsupported here. These measures are not interchangeable. Polling can miss short-lived
children; exit-observed is not an OS exit-cause receipt. Wrapper CPU excludes subprocess
probe CPU. No process recycling policy is installed. An AbortSignal explicitly requests
root cancellation; the final snapshot records surviving observed children.

`node build-observation-vite.mjs ENTRY OUTPUT` executes an isolated Vite build and records
stage, transformed module count and source byte count without module names or contents.
This proves the adapter's real Vite path, not a complete desktop Forge or Swift build.

## Mobile adapter and native update boundary

Mobile collection follows the existing local diagnostics opt-in, bounded local journal,
rotation and explicit export. Root navigation emits route templates, never parameter
values. Frame metrics use CADisplayLink/Choreographer. Android records PSS distinctly
from RSS, Java/native allocations, thread count and available historical exit reason.
iOS uses Mach resident memory/thread APIs and memory warnings; public synchronous
jetsam/exit reason and portable Hermes heap metrics remain explicitly unsupported.

The new `apps/mobile/modules/cindy-performance-observation` native module changes the
runtime fingerprint. A new native package is necessary to expose OS measurements; OTA
alone cannot add them. Existing installations keep working and report the native module
as unavailable. Publish a rebuilt compatible iOS/Android package in the normal native
release cadence before claiming platform coverage. No release is performed by these
scripts. Windows fixture/type checks do not replace Swift/Kotlin compilation or devices.

## Verification

Run the collection, suite-fields and suite-run-facts Node tests; run mobile
`performanceObservation`, `localDiagnostics` and `mobileDebugFiles` Vitest tests.
Use the manager's `verify-collection.py --out ISOLATED_OUTPUT` for >32 MiB JSONL tail,
CSV-after-row-65, malformed-record continuation, targeted readback and intake rejection.
It creates only isolated state, never formal pool entries, claims or account changes.

## Automatic runtime handoff and recovery

Ordinary suite process launches register collection requests. Actual candidate launches
require a collector; auxiliary processes do not. The controlled `CINDY_PERFORMANCE_*`
environment preserves run/scenario/build identity across independent Node processes.
At `finishRun`, immutable runtime exports enter delivery originals, facts and field
reports automatically. Explicit export/ingest is not required. Reused account runtimes
authorize a nested window request before trusted `switchCollectionWindow(windowId)`.
Scene end validates `markCollectionWindowBoundary` without closing capture. The next
scene switch freezes the prior window; runtime shutdown freezes the last one. Operation
origin and physical capture IDs remain separate, including inter-scene and switch-gap
late events. A mixed-scope export can be byte-complete but is not single-scene-complete.

`suite.mjs collection-control --out NEW_DIRECTORY [--crash]` exercises a source recorder
through an actual child and ordinary finishRun without accounts or the global suite lock.
The normal control has no legacy metric and therefore reports suite `incomplete`; its
handoff can nevertheless be complete. Crash windows remain readable but incomplete.
Renderer drain failure, required missing exports, partial files and delivery registration
issues prevent completeness. Replaying retains the original required-launch inventory;
repeated handoff does not register duplicate exports.

`suite.mjs collection-triggers --drivers schema,files,build,outbound,database,markdown
--out NEW_DIRECTORY` invokes bounded production entry drivers. Use Node with `--import tsx`.
The database driver compiles the actual file worker and uses the installed Node ABI
SQLite binding, synthetic tables and191/500/1000 sessions with140000 messages per scale.
These component receipts are not historical client issue receipts. The38 issue plan
records missing client/platform conditions; the original71 scene registry is unchanged.

Producer continuity uses `sequenceScope` or `attributes.producerId` plus clock domain,
including producer lifetime. Frozen manifests, exact sequence ranges, drops and retention
remain separate from timestamps. Missing manifests are unverified, not a clean pass.
JSONL record and aggregation budgets leave explicit missing counts while consuming later
records. The manager bounds ordinary JSON at16MiB and individual JSONL records at4MiB;
hash verification alone never marks content processed.

## Candidate and complete build drivers

`suite.mjs collection-client --config CONFIG_JSON --out NEW_DIRECTORY` runs actual
candidate entries. CONFIG_JSON requires `manifest` (candidate package build receipt),
`profileSource` (accepted anonymous package-reply launch receipt), and a `drivers` array
of `blank-input`, `messages`, `buddy-preview`, `task-create`, `memory`, `lifecycle`,
`settings-prewarm`, `menubar`, or `cancel`. `cycles` is bounded1..100. Candidate launch
uses a newly isolated anonymous profile; an account profile is not accepted by this driver.
`cancel` additionally requires `providerRunAuthorized:true` and an already prepared
provider route. Missing UI/API/route capabilities are blocked, never functional success.
Use `collection-client --plan` to inspect prerequisites without launching a client.

`suite.mjs collection-build --driver forge-package|forge-make|forge-cancel|forge-restart
--out NEW_DIRECTORY` executes the real remote-bundle prebuild and Forge launcher. The
restart driver requires the first root cancellation to be observed, then starts a second
build; nonzero/signalled unexpected exits fail. Post-exit observation follows known
PID+birth identities for a bounded interval and reports surviving descendants. It does
not claim root cancellation terminated the whole tree. Builds need an exclusive local
output window, and these commands never publish. `--plan` avoids build side effects.

`collection-build --driver native-menubar --out NEW_DIRECTORY` packages an isolated
Electron harness around the actual MacMenubarNativeHost and Swift source. It prepares
the helper, repeats unchanged view publications while hidden/open, then suspends it.
This is a real native adapter; Windows reports unsupported, and source bundling is not
Swift compilation or physical panel proof. `--driver swift` invokes the same actual
helper build path. Existing mobile Swift/Kotlin platform limits remain unchanged.

`collection-window.integration.test.mjs` covers one child reused across two windows,
inter-scene/switch-gap/post-switch late events, boundary identity and unauthorized scopes.
Its IPC transport and event ingress are fixtures; production authorizer/router/recorder
and export modules run in the actual child. Electron trusted handler evidence is separate.

### Memory ownership and recovery

The `memory` client driver opens synthetic history in a real anonymous candidate,
leaves it, waits for idle maintenance, archives that exact synthetic task using the UI,
then waits again. Each checkpoint records OS working set/private bytes with PID birth
ticks, target/time origin, independent `Runtime.getHeapUsage` counters, DOM counts and
mounted rows. This is local UI/DB work, not model execution. Use two fresh runs:

```json
{
  "manifest": "ABSOLUTE_CANDIDATE_BUILD_JSON",
  "profileSource": "ABSOLUTE_ACCEPTED_PACKAGE_REPLY_LAUNCH_JSON",
  "drivers": ["memory"],
  "messageRows": 1800,
  "memoryPayloadCharacters": 4096,
  "memoryRecoveryMs": 35000,
  "collectionRetention": { "maxBytes": 4194304, "slots": 8 },
  "privateMemoryDiagnostics": false
}
```

The default pass does not force GC or request SQLite cache release. An explicitly
enabled `privateMemoryDiagnostics` pass requests baseline/loaded/left-idle/archived-idle
captures at the actual lifecycle checkpoints. Each request carries run/build/stage
and request identity through a host-owned file capability. The driver awaits the
matching main PID acknowledgement and verifies the main snapshot's size before
continuing; it also hashes the completed snapshot. There is no periodic four-shot
timer or two-minute cutoff. Missing, failed, stale or incomplete acknowledgements
fail the diagnostic phase rather than standing in for the final archive observation.

Each acknowledgement includes native/GPU capture, a main-isolate heap snapshot and
separately registered DB Worker captures. Native capture runs before the main heap
snapshot; Worker capture follows it. The renderer snapshot follows acknowledgement.
These share phase/request identity but are sequential observations, not one atomic
instant. Snapshots pause isolates and perturb GC; native sampling adds overhead.
Use the default pass for natural recovery and the deep pass for ownership diagnosis,
not production latency/RSS acceptance. The main heap excludes Worker isolates; those
have their own snapshots. At the end the driver additionally captures up to eight
auxiliary pages from the same packaged entry, with target identities and query-key
roles. These final snapshots are distinct from continuous window coverage, and target
IDs are not guessed OS PIDs.

Memory navigation does not enable the separate CPU/Chromium trace recording UI.
Client scenes await owned application shutdown before suite handoff, including on
action failure. Cleanup failure remains a failure. Retention is bounded and forwarded
through the nested UI deliveries; inspect effective retention and rolling-prefix loss.
The generic suite currently classifies these custom functional-contract scenes as
`incomplete` rather than an A-I metrics acceptance. Inspect the actual lifecycle,
OS exit, sealed collection and evidence reconciliation receipts independently; do not
turn that status into a blanket performance pass.

Raw snapshots and native traces may contain private content, addresses and paths.
They stay in the newly isolated run home beside `profile`, in `private-main-memory`
and `private-renderer-memory`. Main diagnostics contain per-stage native files and
`db-STAGE` Worker files; raw graphs/traces are not ordinary SDK event payloads,
exported collection segments or upload sources. No
account home is accepted in this mode. The main collector requires both explicit
`CINDY_PERFORMANCE_PRIVATE_MEMORY=1` and a fresh absolute
`CINDY_PERFORMANCE_PRIVATE_MEMORY_DIR`; policy alone never enables it.

Analyze each completed snapshot locally with:

```sh
node apps/desktop/scripts/performance-benchmark/memory-heap-analysis.mjs PRIVATE_SNAPSHOT NEW_PRIVATE_SUMMARY_JSON
```

The summary binds the source SHA, groups shallow sizes by type and supplies non-weak
root paths for large objects and synthetic payload strings. Dominator retained sizes
are computed for the non-weak snapshot graph: shared descendants belong to their
common dominator. Review conditional/ephemeron edges in DevTools before interpreting
these as exclusive runtime ownership. RSS includes memory not represented by V8;
never subtract JS/external/ArrayBuffer counters as if they were disjoint categories.

### Continuous auxiliary-window coverage

Host-side `window.memory` observes trusted Cindy BrowserWindows, including lightweight
auxiliary windows that do not register a renderer SDK observer. It binds BrowserWindow
and webContents IDs to the actual OS PID and process creation time, records finite
window roles and visibility, and samples every 30 seconds as well as lifecycle events.
Navigation, renderer replacement, close and teardown retire the observed generation;
coverage receipts retain active/retired generations and explicit missing window IDs.
Retired history is bounded to 256 entries with a truncation flag. Hidden/prewarmed
windows remain observed while owned; untrusted or no-longer-owned documents do not.

Optional fixed-command renderer heap probes provide JS/backing-store counters when
enabled and debugger ownership permits. A launch configured for the pre-driver heap
probe does not also run continuous debugger probes. Disabled, unavailable, busy and
failed probes remain distinguishable; a window lifecycle sample is not proof of a
successful heap probe. Working set/private commit are process values: multiple windows
may share one process, so never add them by window. Coverage only demonstrates windows
actually present in that run, not every auxiliary-window product path on every platform.

### DB Worker and SQLite ownership

The private stage collector binds each registered DB Worker to the main PID, thread ID
and Worker generation. `Worker.getHeapSnapshot()` supplies that isolate's object graph
for the same local heap analyzer; stale generations, timeouts, unsupported APIs and
missing Workers remain explicit failures. Worker V8 spaces/external/ArrayBuffer counters
are separate from main V8. Worker RSS is deliberately omitted because the OS process
is shared with Main.

A packaged, hash-checked SQLite diagnostic extension reads actual connection cache,
schema and prepared-statement bytes and lookaside slots through SQLite's status API.
Library allocation bytes/counts cover all connections sharing that SQLite library;
they are not exclusive Worker ownership or additive to connection counters. Zero
library counters that may reflect disabled SQLite memory-status support remain null
with an ambiguity reason. Missing or incompatible extension artifacts are unavailable,
not inferred from database file size or configured cache limits.

Only the private `archived-idle` Worker capture requests `sqlite3_db_release_memory`.
It records connection/library counters before and after the explicit release, including
the return code. This releases unused connection caches without changing persistent
rows or schema. Its result answers whether caches can be released on request; it does
not prove natural idle/archive behavior releases them, or that RSS falls by the same
amount. The stage's native trace precedes this explicit release. Keep natural-pass
results, pre-release counters and post-release counters separate in conclusions.

### Native and GPU allocation evidence

Private capture uses Electron memory-infra detailed dumps plus sampled native heaps.
The offline analyzer retains allocator categories, parent/child structure, cross-process
ownership edges, reported effective sizes, sampled allocation stacks and module maps.
Native heap-profiler packets have a separate ID space from allocator dumps and must
not be merged merely because dump IDs match. Allocator parent/child and shared sizes
overlap; repeated dumps are samples, not additive allocations. Chromium's `sqlite`
allocator does not identify Cindy's better-sqlite3 Worker allocations.

On Windows, VirtualQueryEx additionally measures committed private/mapped/image/other
address-space classes for verified PID generations. These are committed virtual bytes,
not resident pages or extra allocations to add to allocator totals. Other platforms
currently report this classifier unsupported. Native captures share Chromium trace
ownership with CPU captures and never stop another owner's trace.

Native heap sampling starts at the first private capture and remains enabled until
that isolated application exits: Electron exposes no disable API. It cannot reconstruct
allocations predating enable, is statistical, and requires matching Electron symbols
to symbolize native stacks. Captured GPU categories are Chromium allocator evidence,
not an exhaustive per-object census of driver-private GPU/VRAM allocations. Unknown
ownership and the difference between private footprint and reported effective roots
remain accounting gaps, not an exact native residual or automatically releasable bytes.

Analyze each sealed native stage locally with its matching receipt:

```sh
node apps/desktop/scripts/performance-benchmark/native-memory-analysis.mjs PRIVATE_TRACE NEW_PRIVATE_SUMMARY_JSON PRIVATE_RECEIPT
```

The analyzer checks source SHA/bytes, retains missing allocator/native-profile/GPU
process coverage, and lists trace PIDs that cannot be bound to stable Electron process
identities. Its completeness scope is stable processes exposed by `app.getAppMetrics`,
not every OS allocation. `compareNativeMemory` compares root categories only across
matching PID+creation-time generations. File collection success alone is not complete
allocation coverage; inspect the analysis coverage and limitations before interpreting
phase changes. Source tests and Electron harness evidence do not replace four-stage
execution and receipt readback from the rebuilt Cindy package.

Normal SDK D01 also records main allocated/available heap and context counts, independent
renderer JS/backing-store counters when the heap probe is enabled, and message-store
ownership after 30-second maintenance. `renderer.message-cache` exposes counted rows,
characters, current budgets and soft-eviction eligibility. Characters use the existing
UTF-16 eviction estimator, not exact allocated bytes. `renderer.message-cache-release`
is emitted after actual purge/soft eviction and records removed and remaining store
references. Removing this owner's references does not prove all other owners or the
OS released memory. Active/busy/ineligible sessions are protected; an eligible warm
cache below budget can intentionally survive indefinitely. The new report expectations
are optional for old captures; absence is unmeasured, never zero.

### Six-journey observation export

The workload runner writes `journey-observations.json` after its action and evidence
ledgers finish. Its `cindy-journey-observations` version 1 envelope contains normalized
`records`, explicit `gaps`, supplementary `observedCosts` and source hashes/locators.
It carries observations to an external scorer; it introduces no scoring thresholds,
diagnosis or changes to normal SDK log emission. Export status is recorded separately
in `workload-ledgers.json` and the output is included in the existing disk budget.

```sh
node apps/desktop/scripts/performance-benchmark/suite.mjs workload run --config WORKLOAD_CONFIG_JSON --out NEW_RUN_DIRECTORY
node apps/desktop/scripts/performance-benchmark/suite.mjs workload export-score --in FINISHED_RUN_DIRECTORY --out NEW_OBSERVATIONS_JSON
```

The offline command reads completed originals without changing them and refuses to
overwrite its destination. It does not launch Cindy or acquire new measurements.
Missing historical environment remains unknown; the current export host is not used
to fill it. New runs capture host platform, architecture and hardware at run start.
New drivers observe Electron/Chromium versions, viewport, visibility and host hardware.
Missing observations remain unknown even beside a complete sibling; conflicting
observations fail comparability. Optional declarations must match the observed facts.
The host snapshot establishes uncontrolled background load, not an idle-machine claim.
A minimal natural-run environment declaration is:

```json
{
  "platform": "win32",
  "visibility": "visible",
  "measurementMode": "natural"
}
```

Use `diagnostic` for intrusive diagnostic runs; absent or unknown modes are not promoted
to natural runs. Dataset, task, variant, provider boundary and driver identity remain
in the comparison conditions. Several actions within one run are not independent runs.
Multiple variant scopes within one journey currently produce a gap rather than a pooled
score input; use separately recorded conditions for that comparison.

Adapters cover the 18 metric contracts across entry, history, release, project,
concurrency and fault recovery. Entry cold/warm measurements require actual native
process generations and the production visible-interactive milestone; warm means a
same-profile relaunch, not a repeated navigation. Cold does not mean flushed OS cache.
Engine boundaries and opaque local turn correlation are documented in
`real-usage/engine-score-contract.md`. Synthetic model aliases remain in originals;
only verified identical provider definitions can share comparison conditions.

Completion requires the planned windows and actual ordered action identities.
Correctness is recomputed from product originals, not a supplied success flag.
Desktop entry plans report the Windows tray quota check in `auxiliaryAcceptance`.
Missing quota evidence does not block the startup journey score. Its request
must be verified in the dedicated capture, and a failed attempt keeps its
outcome and cost. Unsafe or unconfirmed cleanup still stops the driver. Earlier
plans retain their original acceptance rules on replay.
The local candidate report's `journeyCoverage` lists which journeys executed,
which completed their primary checks, and which have a successful execution
window. Verified quota stops are listed separately. The existing strict
acceptance fields still include the failed window.

The concurrent driver holds the actual IME composition open for at most one
second while waiting for a new stream event from the same session. Only events
between trusted composition start and completion prove overlap. The wait does
not enter the individual beforeinput-to-visible-editor measurements. A missing
event leaves the concurrency prerequisite unproven.

Missing ledgers, incorrect owners, incomplete collection or cleanup and exceeded
output budgets cannot earn formal eligibility. Immutable journey-check and budget
failure receipts are driver evidence, never substitutes for product results.
Fault success rate includes verified provider and native-tool injections; missing
recovery stays in its denominator. Recovery validation turn completion is not the
not-ready-to-ready latency measured by `fault.recover`.

Supplemental records retain failed attempts, samples, local host stages and natural
resource costs alongside the main median. The release trajectory covers activity,
clear, release and recovery with bounded singleflight sampling. Dynamic PID/birth
trajectories are separate from fixed-process-set residuals. Private committed bytes
are not working set or dedicated GPU memory; sampled peaks are not instantaneous
peaks, and residuals alone do not prove leaks. CPU uses one logical core as 100%.

For a controlled SDK off / normal / intrusive comparison, provide the same verified
candidate, anonymous profile and fixed memory workload to:

```powershell
node apps/desktop/scripts/performance-benchmark/real-usage/observation-overhead.mjs --config MEMORY_CONFIG_JSON --out NEW_DIRECTORY --repeats 3 --interval-ms 1000
```

Observer protocol `owned-tree-observation-v2` retains bounded stage/reason/class
diagnostics and failed sampling attempts. A recoverable gap permits later samples
but keeps that recording incomplete; CPU deltas never bridge failed/partial
attempts. Requested intervals are not guaranteed cadence: reports retain actual
intervals and read costs. Missing samples/CPU intervals are `null`, not zero;
comparison statistics expose contributing counts and reject mixed or unknown
observer protocols. The real Windows PowerShell root/child-exit regressions are
discovered by `test:performance` (skipped outside Windows), or can run directly:

```powershell
node --test apps/desktop/scripts/performance-benchmark/real-usage/observation-overhead.test.mjs apps/desktop/scripts/performance-benchmark/real-usage/observation-overhead.windows.integration.test.mjs
```

First-seen descendants require both the CIM child creation timestamp (exact
microsecond truncation of the OS 100 ns birth ticks, not a tolerance window) and
birth no earlier than the verified parent generation. An unproved candidate is
reported as a gap and is neither adopted nor traversed; previously owned PIDs
continue to require the exact original birth ticks.
The parent PID must retain the same exact birth before and after each CIM query;
an unproved parent invalidates that entire newly enumerated child batch.

The runner rotates three modes and uses the same external sampling in each. Off means
the SDK is disabled, while the benchmark still observes the process. Runtime policy
receipts and launch/absence evidence are distinguished. CPU before the first sample,
short-lived processes and unobserved exit tails remain explicit coverage limits.
Intrusive snapshots and forced collection never enter natural performance scores.

Code coverage and offline tests do not establish packaged acceptance: every metric
still needs valid originals and at least three comparable independent recordings.
Ideals, scoring profiles and their version registry live in the scoring tool, not
the SDK. Historical missing endpoints cannot be reconstructed by exporting again.
