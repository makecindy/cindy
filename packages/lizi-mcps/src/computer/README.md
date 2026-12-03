# Computer Use observations

Discover only the schemas needed for the next operation, for example
`list_tools({"names":["list_windows","get_window_state","click"]})`.
An empty argument object still returns the complete catalogue. MCP argument
objects are not CLI flags; `list_apps` accepts no `running_only` filter.

After selecting the actual `pid` and `window_id`, read the window once. A
subsequent action can request the next usable observation in the same call:

```json
{
  "name": "click",
  "args": {
    "pid": 123,
    "window_id": 456,
    "element_token": "<token from the latest observation>",
    "observe": {}
  }
}
```

`observe: {}` returns text; `observe: {"include_screenshot": true}` requests
visual evidence through the normal host screenshot path. Omitted `query`,
`max_elements` and `max_depth` inherit the latest successful observation of
that session/window. Override them only when the target is outside the current
scope. The returned `observation` uses the ordinary read result envelope and
registers fresh element tokens and secure-field frames. It is mutually exclusive
with `postcondition`, which checks an explicit assertion instead.
Invalidating element references does not discard that scope: automatic evidence,
failed reads and failed verification keep the last successful explicit read's
bounds, while old tokens remain stale. A successful later read replaces the scope.

Delivery and observation have separate outcomes: inspect `observation.ok` and
the returned state before continuing. Failed reads do not undo delivery, and
unknown delivery is not proof that the goal succeeded. Input is never replayed
automatically. Refused actions do not trigger the optional observation.
An action exception marked `outcomeUnknown` also honors `observe`, preserving
its error code and partial-input progress alongside the new observation. A failed
observation does not replace the original action error. Cancelled actions and
unresolved window identities do not trigger this follow-up read.

Cindy MCP supplies the task's stable driver session and is Cindy's desktop
input entry. The native `cua-driver` CLI/MCP, `osascript` keystrokes, `cliclick`,
CGEvent scripts and clipboard paste are not alternatives: they skip the session,
the secure-field refusal, remote-input and user-activity yield and result
verification. Cindy always denies the user's own `cua-driver` / `cua`
MCP registrations for Claude Code (`maker-host/capability-routing.ts`;
Cindy's Computer Use setting is the one switch for driving this desktop, and a
raw driver server would bypass it exactly when it is off). Cindy-managed driver
installation skips the upstream automatic Skill/MCP setup and self-test via
`CUA_DRIVER_NO_CONNECT=1` / `CUA_DRIVER_NO_TEST=1`. Cindy filters the upstream
Skill from Claude Code and Codex for local tasks and from the ACP briefing and
`/` list it supplies, including copies discovered in the project. Pi retains
native Skill activation, and external ACP engines control their own discovery.
Shell-synthesized input is denied by a Claude PreToolUse guard (local runtimes only; full-access
included) and, under Ask / Auto, by the shared reviewer policy for the computer
running Cindy (`maker-core/agents/shared/desktop-input-shell.ts`,
`continuation-policy.ts`). Codex full access has no host interception point and
Pi full access is left native. A refusal is a result to report. Reuse discovered process/window identities; do not guess bundle IDs.
Foreground input already activates its target, so a preceding `bring_to_front`
is usually redundant.

## Routing facts from the 2026-10 audit

- `USER_INPUT_ACTIVE`: foreground delivery is refused while system input newer
  than the Agent's own last dispatch is under three seconds old
  (`powerMonitor.getSystemIdleTime`, whole seconds). Background delivery and
  focus-free `set_value` writes are unaffected. Explicit foreground `set_value`
  respects the same guard as other foreground input. The refusal covers that foreground input only: the
  error and the workflow steer the Agent to background routes (window-local
  coordinates, `double_click`, menu bar items, `set_value`, files or CLI) and to
  waiting or asking only when none works.
- `HOTKEY_BLOCKED`: lock-screen, log-out and sleep chords never reach the driver.
- `CUA_UNAVAILABLE` carries `reason`: `screen_locked` (host power monitor),
  `app_control_not_allowed`, `window_gone` / `window_not_on_screen` (from
  recovery discovery) or `driver_error`. Recovery discovery is compacted to
  window identity fields.
- `app_control_not_allowed` (2026-11-24): the driver reported AXError -25211
  (`kAXErrorAPIDisabled`) for the target. On macOS 27.3 and later a person can
  allow CuaDriver to control only chosen apps, and every other app answers this
  way while its window stays visible to discovery, so the window checks must not
  run first. A thrown action error with the same evidence carries the same
  `reason` and `next_step: "check_permissions"`. The driver only reports it in
  prose, so [recovery.ts](recovery.ts) matches the code and its name.
- `list_windows` identities add `ios-simulator` (Simulator.app, Device Hub) with a
  hint that synthetic input is not delivered there, and a `set_value` hint for
  Electron / browser targets. `set_value` was verified on Cindy's own composer:
  the field updates and its send button enables, without focus.

## Linux X11 readiness and text entry

Linux's permission status is separate from whether an application exposes its
controls. The desktop session needs a running AT-SPI bus (`at-spi2-core`) with
`org.a11y.Status.IsEnabled` enabled before the target starts. Do not launch GUI
targets with `NO_AT_BRIDGE=1`. An application started without the bus may need
an owner-coordinated restart after the session is repaired. For Chromium/Electron,
`--force-renderer-accessibility=complete` enables a complete tree at launch.
Confirm a real input field through `get_window_state`; a window screenshot alone
does not prove readiness.

`set_value` accepts optional `delivery_mode`. With no mode supplied the driver
retains its default; a background refusal never selects foreground automatically.
On X11 without writable `/dev/uinput`, CUA 0.47 can require explicitly authorized
foreground delivery for a field without an AT-SPI EditableText/Value write route.
This uses the same snapshot, secure-field, session, input-ownership and user-activity
guards as existing Computer Use calls. The host credits actual CUA keyboard paths
(`click_type_fg`, `click_select_fg`, `click_type_mpx`, `click_select_mpx`) as Agent
input, while AX-only writes retain the existing user-input protection.
While `set_value` is pending, its route is not known: owner activity is reported
as unknown so the away guard defers. After an AX result, the real idle clock is
used again; a reported keyboard path receives the existing Agent-input credit.

MCP dispatch and activity regressions live in
[computerMcpServer.test.ts](computerMcpServer.test.ts) and Desktop's
[`computer.test.ts`](../../../../apps/desktop/src/main/mcp-integrations/__tests__/computer.test.ts).
Native GTK and Chromium verification must be reported separately from these tests.

## Background pointer advice (2026-11-06)

On macOS 27, cua-driver 0.37 stamped screen points on window-routed clicks and
every background coordinate click or element `double_click` missed by the
window origin (fixed upstream in trycua/cua#5492, first in 0.39 and the
2026-11-05 nightly). Its delivery note then said to retry with
`delivery_mode:"foreground"` if nothing changed, which `USER_INPUT_ACTIVE`
refuses while the person is working. `normalizePointerAdvice` in
[result.ts](result.ts) replaces that advice on delivered `click`,
`double_click`, `right_click` and `drag` results with a background-first hint;
refusals keep the driver's prose, because there only the foreground reaches the
target.

A `click` on a row label without `AXPress` is answered by an `AXSelected` write
reported as confirmed. That proves the selection, not the app's click action:
Xcode's project navigator stays on "No Selection". Cindy reports it as
`unknown` with a hint to click the row's coordinates or `double_click` it. The
variant where the driver delivered a coordinate click and read the selection
back stays confirmed.

## Window-local scroll coordinates

`scroll` accepts `x/y` in the latest `get_window_state` screenshot's pixels,
with an exact `pid/window_id`. Supply both coordinates and omit element selectors.
The host forwards the point through the ordinary session, input-ownership and
driver-contract checks; it does not convert the point to screen coordinates.
Drivers that do not advertise coordinates reject the call before delivery instead
of dropping the point and scrolling somewhere else.

On Windows, [cua-driver 0.46.1](https://github.com/trycua/cua/blob/cua-driver-rs-v0.46.1/libs/cua-driver/rust/crates/platform-windows/src/tools/scroll.rs)
tries the indexed element's UIA scroll action first.
For a project-row button without that action, its foreground wheel fallback uses
the window center unless `x/y` is supplied. Use a screenshot point for nested web
scrollers. A fresh observation must confirm movement; do not replay an uncertain
scroll automatically. Background refusals and input guards still apply.

This coordinate entry fixes Cindy's previously closed schema, which described
point targeting but rejected `x/y`. It does not change the upstream element fallback.
The MCP-entry regression covers coordinate delivery and malformed targets; native
movement must be validated separately against the running version.

## Input failure advice

For `type_text`, `background_unavailable` and `type_text_incomplete` preserve
error codes and structured progress/uncertainty, but replace driver recovery
prose with Cindy MCP guidance. The driver may suggest pixel-targeted typing or
foreground retries; Cindy's `type_text` schema does not accept `x/y` and a refusal
must not trigger an automatic route change. Inspect web-content fields with
`get_window_state`; `set_value` with a fresh element token is the supported text
route when continuing is appropriate. After incomplete typing, do not resend the
text or suffix without inspecting what happened. Observation success is not
input completion. This applies to both thrown errors and returned refusals.
See [result.ts](result.ts) and the MCP-entry regressions in
[computerMcpServer.test.ts](computerMcpServer.test.ts).

## CUA 0.37 compatibility

On 2026-10-22, a read-only native check reproduced `typed_output_mismatch`
(`returned_element_count does not match elements`) with `tree_format: "both"`
and `since: "latest"`. Full actionable observations therefore keep structured
elements and do not request a diff. Automatic evidence, which cannot supply
tokens for later actions, uses Markdown diffs with the previous traversal scope.
The adapter drops `since` for older drivers that do not advertise it. The
permission-switch locator also discovers the installed schema once per connection
and explicitly requests structured elements when supported.

## Validation and cost, 2026-10-22

Measured through the production MCP server and an in-memory driver, against
base `0a9987b416`:

| Measurement | Before | After |
| --- | ---: | ---: |
| Advertised MCP catalogue, JSON bytes | 1,540 | 2,023 |
| Complete discovery response, UTF-8 bytes | 42,269 | 50,028 |
| Discovery for `click` alone, UTF-8 bytes | 42,269 (full list required) | 5,455 |
| Driver calls after an initial read, for unknown click delivery followed by a usable read | 3 | 2 |
| Model tool calls for that action and usable read | 2 | 1 |

The full response grows because actions advertise the optional observation
schema; focused discovery is about 87% smaller than the previous full response.
Repeated MCP catalogues were byte-identical within each version. Tool names,
system-prompt assembly and usage accounting are unchanged; this is not a
measurement of vendor cache-hit rates or live model latency.

Regression coverage runs through real MCP dispatch for token freshness, session
and scope retention, separate action/read outcomes, refusal and password-field
protection. Desktop tests exercise schema adaptation and the switch locator with
both older and modern driver contracts. GUI mutations use mock drivers in these
tests; the native compatibility check above only read a window.

A separate native macOS benchmark used the production MCP server and actual
CUA 0.37.0 against a dedicated AppKit window with 80 static rows. Each click
incremented a counter, verified through the next AX observation. Twelve
alternating before/after pairs per mode produced 48 measured actions, plus
eight excluded warmups; all 56 postconditions passed.

| Median per action and usable observation | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| Text observation | 782.5 ms | 713.6 ms | 8.8% |
| Screenshot observation | 882.1 ms | 774.0 ms | 12.3% |
| Text response JSON | 11,591 B | 6,076 B | 47.6% |
| Screenshot response JSON | 12,007 B | 6,492 B | 45.9% |

Both versions used the same driver, window and traversal bounds (200 nodes,
depth 15). Timing starts after the initial observation and ends with the next
usable snapshot. Actual clicks returned `unverifiable`, so the old path made
three driver calls and the new path made two. This measures the production MCP
server and native driver, not the full Electron host or model/network latency.
PNG bytes are excluded from JSON sizes. The small controlled sample does not
establish an improvement in complex-task success rates or overall token costs.
