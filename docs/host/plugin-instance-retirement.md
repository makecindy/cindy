# Plugin confirmation invalidation and internal drain

This change covers normal stop, disable, update, uninstall and account teardown. It does not recover historical approvals or determine outcomes from an older Host.

## Confirmation contract

Pending confirm/form operations invalidated by an instance lifecycle change return ok:false,errorCode:"LIFECYCLE_INVALIDATED". Internal bridge promises reject with PLUGIN_LIFECYCLE_INVALIDATED; boolean consumers must not treat this as a user decline. File-grant consumers preserve reason:"lifecycle_invalidated" and do not create a deny receipt, copy files, grant access or dispatch the old operation. Mobile confirmations are invalidated by exact instance too.

Ordinary user decisions retain their existing shapes: ok:true,confirmed:boolean and ordinary form submit/cancel results. Other instances are unaffected. Dismissal removes the pending request; a late UI reply cannot resolve it. A reply already delivered before invalidation is checked again before returning to the caller.

Consumers handle lifecycle invalidation as a stopped operation, preserve uncertain historical outcomes and obtain a new user decision for a future action. It is neither permission to retry nor evidence that an external effect was rolled back. There is no public lifecycle/epoch/retirement query or legacy maintenance API in this change. Consumers must not depend on cindy.host.lifecycle(), diagnostics lifecycle, or manage_plugin_legacy_execution from earlier candidate revisions.

## Internal stop boundary

An in-memory generation binds the exact instance, account scope and approved installation revision. Normal runtime admission and tracked Host-tool/FS/confirm/form operations share it. Stop synchronously closes that generation before invalidating prompts and awaiting the existing broker stop path and tracked operations. No new generation is admitted before completion. A timeout or failure keeps admission closed; a late success cannot reopen it. Account teardown waits for every captured generation even if one fails.

Asynchronous continuations recheck the generation and installation/account identity. A filesystem write already accepted may complete; the barrier waits for it and refuses its stale result. Long-lived watches use a generation predicate independent of the setup request's lifetime. This neither undoes accepted writes nor proves the outcome of remote services or unmanaged processes. Installation updates preserve the existing plugin-update stop attribution and permission checks.

Browser sandbox idle disposal is not an instance retirement. The existing five-minute idle policy remains, including its browser-resident, activity, panel and subscription exemptions. Resident Node workers and ACP declarations do not permanently pin an otherwise idle browser. Browser disposal does not call the retirement barrier or stop/block the broker. Explicit instance stop still revokes the browser and Node/harness together. Existing browser resource cleanup remains in place.

## Scope and evidence

No new persistence store, OS restart flag, cross-boot isolation, public receipt or old-incident recovery workflow is included. A fresh process does not reconstruct old generations or user decisions. Existing user data is not cleared, archived or relabeled.

Deterministic unit coverage exercises account/revision races, timeout and revoke failure, pending confirmations, late replies, real installation store and enable-service integration, real filesystem operations and broker stop behavior. Browser-idle tests cover ACP before start, during startup, running and after exit; the browser must actually stop while engine admission remains available. Production Desktop and Node Host callback tests separately verify that page stop/crash/update does not invoke whole-instance retirement.

Run the focused pluginRetirement, pluginRetirementStore, fsSlot, nodeRuntimeBroker, ghostIdleAndPollGuard, hostToolSlot, confirmSlot, formSlot, ghostGrantConfirmBridge and mobilePageService suites, Desktop main/main-tests/main-tests-b type checks and affected Host tests.

The plugin-retirement-native/run.mjs script launches a separate anonymous Electron process with an empty profile, blocked network and no production bootstrap, credentials, database initialization, MCP or visible windows. It bundles the real confirmation UI/bridge/slot, filesystem slot, broker and runtime. Assertions cover visible confirmation dismissal, late-answer refusal, real managed-child exit, real sandbox destruction, accepted file-write drain, a new generation's write, preserved anonymous draft/focus and ordinary cancellation. Build input hashes and results are recorded alongside screenshots. Fixture seams are IPC registration, sandbox adapter/sender map, anonymous child and the deterministic write delay.

These checks do not establish deployment or recover an old incident. Production installation/restart requires separate authorization. Windows packaged-browser compatibility acceptance belongs to the independent browser-input PR, not this retirement scope.
