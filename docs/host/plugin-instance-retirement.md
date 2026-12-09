# Plugin instance retirement v1

This is a main-branch candidate. It does not establish the outcome of a confirmation or write issued by an older deployed Host.

## Identity and query

The Host creates a boot/observer UUID and a random epoch on admission. An epoch binds an exact instance key, Host account scope (including Desktop owner generation), and approved installation revision. The installation receipt is re-read at asynchronous boundaries. Caller payloads cannot supply or certify these facts.

`get_plugin_runtime_status({plugin_id: "<exact instance key>"})` projects each matching plugin's `lifecycle` through the existing authorized diagnostics route. Plugins may call `cindy.host.lifecycle()` through their authenticated page sender. Extra caller-supplied target or epoch fields are ignored: a valid sender still receives its own instance's projection, not a rejection of the entire query. An unknown sender is rejected with `PERMISSION_DENIED`. Caller fields cannot override query identity or certify retirement. Older Hosts without the method have no retirement contract. Querying never admits or stops an instance, dismisses a prompt, or changes approval. An unavailable installation yields no affirmative retirement evidence.

The projection contains `protocolVersion:1`, `bootId`, `instanceId`, `currentEpoch`, `currentRevision`, `previousBoot:"unknown"`, and `retirement:null | receipt`. A receipt contains old `owner/revision/epoch/bootId/instanceId`, `state:"retiring"|"retired"|"unknown"`, `retiredAt`, `oldWritesDrained`, `channelsRevoked`, and `confirmationsInvalidated`. It is a point-in-time projection, not a write permission, user decision, or guarantee that no newer epoch is running. Consumers compare exact instance, boot, epoch and revision to their captured operation; never infer a historical toolUseId/requestId binding. Only the latest receipt per instance and account is available in this observer.

## Stop and admission

For an observed Run, existing stop/update/disable/uninstall paths seal admission synchronously, invalidate pending confirm/form requests, revoke the logic sender and broker processes, and await tracked Host operations. With no observed Run, `retire` itself returns without calling invalidate or revoke and creates no receipt. Normal per-instance disposal now independently invalidates confirm/form and mobile confirmations even in that case; it still does not fabricate a tracked retirement receipt or prove that the entire plugin has stopped. New epochs cannot start until the prior tracked one is retired. The original `plugin-update` stop attribution is retained. A revision already replaced on disk can retire its tracked old epoch under the same account; a revision or owner changing during drain invalidates the attempted receipt. An account change cannot borrow a receipt or admit the same instance while its previous epoch is unsettled.

Confirm/form invalidation returns `ok:false,errorCode:"LIFECYCLE_INVALIDATED"`; bridge promises reject with `PLUGIN_LIFECYCLE_INVALIDATED`. Ordinary responses remain `ok:true,confirmed:boolean` or the existing form result. Internal boolean promises never resolve `false` for lifecycle invalidation. Mobile-origin pending confirmations are invalidated by exact instance too. An error or unavailable response is not a user decline.

FS requests capture the installation and owner, recheck after awaits and before mutations, and remain counted until completion. Operations already accepted by a filesystem/deposit service may finish; the barrier waits and rejects the stale result, not rolls it back. The barrier includes broker-managed processes and tracked Host-tool/FS/confirm/form continuations. It does not undo files, external service effects or arbitrary unmanaged processes. Stop timeout (15 seconds) or revocation failure becomes `unknown`, blocks admission, and cannot be promoted by a late completion. This candidate adds no automatic retry or persistence subsystem.

## First adoption and restart

Normal account teardown drains captured old runs before resetting runtime services; it does not require an active-account query to recover the already captured owner. Regular per-instance retirement still rejects an owner change during drain. Teardown waits for every captured run even if one fails, and failed runs remain blocked. Browser idle reclamation retains sandboxes of plugins requiring resident Node workers.

Per-instance file-grant confirmations settle with `confirmed:false,reason:"lifecycle_invalidated"`, without a deny receipt. FS maps this to `PLUGIN_LIFECYCLE_INVALIDATED` and does not write. Other instances and normal user decisions retain their existing behavior. Long-lived directory watches use an epoch/installation/owner predicate independent of the setup request count; ending the agent call, replacing the epoch, or revoking the instance still invalidates the watch.

This module cannot hot-adopt old uninstrumented closures. A new observer starts with no prior receipt and `previousBoot:"unknown"`, even on the same profile with an old receipt file supplied by a caller. Stopping an unobserved instance creates no fabricated epoch or positive receipt. A new epoch permits future tracked operations only; it says nothing about old confirmations.

A separately authorized normal Host shutdown/upgrade and old main-process/managed-worker exit are necessary but not sufficient to close a historical incident. This candidate has no supported cross-boot evidence producer or consumer. An Agent recording those exits, an updater success message, a new boot, or a file containing an old receipt cannot supply the missing instance/revision/epoch binding. No normal upgrade of this candidate can turn a legacy unknown confirmation into retired or declined. Do not mutate a business plan or synthesize user cancellation to bridge this gap. Its isolated test demonstrates real process exit followed by a second process using the same empty profile; the second public projection still has no retirement receipt.

## Reproducible local evidence

Run targeted unit suites `pluginRetirement`, `pluginRetirementStore`, `confirmSlot`, `formSlot`, `fsSlot`, `mobilePageService`, `nodeRuntimeBroker` and diagnostics, plus Host deferred-restart and plugin-engines suites. The store test uses the real package installer/receipt store and normal enable service. Broker unit tests use deterministic fake child processes; the native test uses a real local child.

`node apps/desktop/scripts/plugin-retirement-native/run.mjs` bundles real slots, bridges, broker, runtime, page bridge, and React confirmation host. It refuses production bootstrap/account/database imports before launch; sets all Electron paths under a persistent empty test profile; blocks network and uses no ports, accounts, production MCP, single-instance forwarding or visible windows. It creates hashes/import manifests beside screenshots/results in a sibling test directory. Fixture seams are IPC registration/identity roster, sandbox adapter/sender map, anonymous child entry and deterministic write gate. The write gate delays an accepted real file write; it does not replace the file operation.

Assertions cover real UI dismissal, late reply refusal, managed child exit, logic webContents destruction, write drain, new-epoch file write, unchanged anonymous input/focus, ordinary cancel, and unknown history across a second native process. Production bootstrap/updater composition, real account-owned sandbox mapping, mobile native display, and the deployed old request outcome are not established by this harness. Production rollout still requires review, a traceable release build, and authorized validation of those boundaries. No local result means the deployed incident is resolved.

## Normal upgrade evidence boundary

The current Desktop path is `agent-app-update/index.ts` → `agentAppUpdateService.ts` → `updateService.ts` → platform updater. The account-scoped `restartRecords.ts` file contains only `requestId`, `sessionId`, `fromVersion`, optional `targetVersion`, `requestedAt`, and `pid`. Its parser drops extra caller fields. A notification is delivered after a different PID starts, using a version comparison; it is not an assertion that the old PID or workers exited. The macOS script waits for the old PID, replaces the app bundle and probes a process path. Its logs contain no plugin epoch/revision evidence and have no lifecycle query consumer.

The current plugin `before-quit` handler calls runtime/broker `destroyAll`; it does not await all instance retirement barriers or export their results. Generic quit disposers can time out and continue. Neither a successful notification nor a completed disposer is a retirement certificate. The v1 `bootId` is an observer identity; it does not establish continuity with a prior observer.

`pluginRetirementUpgrade.test.ts` exercises the real restart record parser and notification service together with the production lifecycle IPC callback and page bridge. A newer version, same PID, corrupt record, extra caller certificate, and a genuine prior in-memory receipt all leave a fresh observer's public history unknown. The request cannot import caller-supplied evidence and cannot change activity/admission.

## Cross-boot and consumer boundaries

Same-boot retirement requires a tracked epoch. The separate opt-in [legacy execution maintenance](plugin-legacy-execution-maintenance.md) contract abandons prior-OS local execution without importing historical user decisions or claiming an old per-request receipt. Neither contract supplies write permission.

Consumers capture the Host-provided instance/boot/epoch/revision before a new tracked operation and later match all identity fields and completion flags. Null, unknown, missing early identity or unsupported older Hosts cannot authorize continuation. Preserve the consumer's operation/account/content bindings and journal; integrate and test archival explicitly rather than inferring it from the Host API's presence.

The ordinary updater notification is not a lifecycle witness. This implementation does not transfer tracked retirement receipts across Host boots and does not establish outcomes for uninstrumented predecessors. Production rollout requires a reviewed build and separately authorized maintenance; targeted or anonymous tests do not certify a deployed instance.

## Native owner assembly

`node apps/desktop/scripts/plugin-retirement-native/run.mjs --owner-assembly` uses the real installation store, `appSessionState` local anonymous owner, owner directory mapping, receipt-based session partition, `electronSandboxAdapter`, sender registry, production `ghostPreload`, and public `cindy.host.lifecycle()`. It checks real sender destruction, signed-out isolation and owner-generation separation. A second Electron process reuses only its own empty test profile, reads the genuine update-marker store, delivers the normal version-success notification into a test sink, and still returns no prior lifecycle receipt.

The launch wrapper, IPC registration, target-binding composition, updater version metadata/notification sink and anonymous plugin are test assembly. The updater is never spawned. This is not the complete Desktop bootstrap, authentication flow, packaging or platform updater. The import audit rejects production startup, credentials and database initialization; only database schema and the uninitialized current-client accessor can be included transitively. The test asserts there is no initialized DB client. Production secure WebPreferences and scheme policy are unchanged; fixture pages load only same-scheme resources. No live account, production window, port or MCP is attached.
