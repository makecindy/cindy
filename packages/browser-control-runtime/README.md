# @cindy/browser-control-runtime

Neutral, in-process browser-automation runtime for Cindy. Exposes a small,
stable contract (`BrowserControlRuntime`) that the `cindy_browser` MCP and the
desktop host drive — without depending on any upstream product API or surfacing
an upstream product name in product code.

## Layout

```
src/
  types.ts            Public contract: BrowserControlRuntime / Request / Result
  runtime.ts          createBrowserControlRuntime() — drives the vendored
                      in-process route dispatcher behind the contract
  unavailable.ts      A safe "not configured" runtime
  shim/               Hand-written replacements for the upstream plugin-sdk
                      surface the vendored core imports (see shim-spec)
    _local/           Faithful ports of small self-contained upstream helpers
                      (errors, ports, redact, tmp-dir, browser-cdp, text-utils)
  _generated/         GENERATED — DO NOT EDIT. Produced by sync.mjs:
    extension/        vendored browser core (extensions/browser/src/**)
    leaf/             vendored SSRF / security leaf closure (src/infra, src/security)
    packages/         vendored net-policy + normalization-core
    vendor/fs-safe/   vendored @openclaw/fs-safe dist (zero-dep, version-pinned)
  __tests__/          runtime + SSRF contract tests
upstream/
  MAINTAINING.md              维护者必读:三层架构 + 踩坑清单 + 上游同步 + 中性约束
  browser-runtime.lock.json   pinned commit + fs-safe version + content hash
  vendor-manifest.txt         the 133 core files
  shim-spec.md                exact named-export surface each shim must provide
  STATUS.md                   交付现状
  BUILD-PLAN.md               历史设计笔记
```

> **改这块代码前先读 `upstream/MAINTAINING.md`** —— 它记录了集成层(desktop host + cindy_browser MCP)以及所有踩过的坑与不变量。

## Updating from upstream

```
pnpm sync:browser-runtime --ref=<commit-or-branch>
pnpm --filter @cindy/browser-control-runtime build   # surfaces any shim gaps
pnpm --filter @cindy/browser-control-runtime test     # contract + SSRF guard
```

`_generated/**` is regenerated wholesale; never hand-edit it. To change behavior,
edit `sync.mjs` (vendor set / import rewrite) or the hand-written `src/shim/*`.

## Launch guard

The desktop host's write/ownership guard (`assertBeforeStart`) must survive the
real launch boundary, not only the outer `startInRoute`: `runtime.call(request,
options)` carries it for that call through AsyncLocalStorage, the copied-login
wrapper re-checks it around every await (status, port probe, snapshot), and the
vendored launcher consults `shim/managed-launch-guard.ts` before the managed
profile write (mkdir / decorate) and before every spawn (bootstrap, main launch,
ENOENT rediscovery retry). A refusal rethrows the host's original error and never
stops a browser: it was never started, and a stop could hit a successor owner.
Calls without a guard keep the plain semantics. Regression:
`src/__tests__/managed-launch-guard.test.ts` and the desktop
`browser-backend/__tests__/external-chrome-backend-launch-guard.test.ts` /
`browser-real-profile/__tests__/launch.test.ts`.

When a refusal lands after the copied-login launch enabled the Cindy-real
profile, the wrapper restores the isolated profile and CDP port and withdraws
only its own snapshot through the identity-checked discard — never a recursive
delete of the shared Cindy-real tree.

## Security note

The SSRF/path-containment *decision logic* is vendored upstream code, not
re-implemented. `src/shim/ssrf-runtime.ts` only re-implements the thin fetch
*shell* that composes those vendored primitives (`isBlockedHostnameOrIp`,
`resolvePinnedHostnameWithPolicy`, `createPinnedDispatcher`). The SSRF contract
tests assert the real teeth still block cloud-metadata and private IPs, so a
future sync that weakens them fails CI.
