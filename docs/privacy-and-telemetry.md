# Privacy & telemetry

[简体中文](privacy-and-telemetry.zh-CN.md)

**Official distribution builds** include [TapDB](https://www.taptap.io/tapdb)
usage analytics for app launches and return visits, including a device identifier
and OS / app version. After sign-in, visits use a regional account alias. The same
alias links daily model choices and token totals from participating desktop
devices. Payment statistics use a separate alias. Desktop uses a fresh device
identifier. On mobile, someone with older records may be able to link the new
alias to the original account ID through the existing device identifier.
These statistics exclude chats, prompts, files, working-directory data, and unlisted
model names, custom provider names, or endpoint addresses. Custom or opaque models are
collapsed to a generic bucket (`other`) plus a closed public model-family category when
locally identifiable.

**You can disable usage analytics without editing code**: on Desktop, use
Settings → About → Usage statistics; on Mobile, use Usage statistics in Settings.
The SDK checks the stored privacy-consent state and the statistics preference,
which defaults to on. Accepting the Privacy Policy records consent; a one-time
migration also records consent for eligible existing signed-in users.
Upgrading keeps the current setting. Per-account model usage starts at upgrade
and enrollment on each desktop. Earlier usage is not uploaded as account history.

**Known Mobile exception:** enterprise SSO skips the policy-acceptance step. If no
analytics consent record exists and that sign-in is restored after restarting the
app, the current migration can mark even a new installation as consented. With
TapDB configured and statistics enabled, reporting can then start without explicit
policy acceptance. See [Mobile sign-in restoration](../apps/mobile/src/auth/AuthContext.tsx)
and the [consent migration](../apps/mobile/src/analytics/analyticsConsentStore.ts).
Turning off Usage statistics prevents reporting from being enabled by this migration.

- Desktop stops subsequent analytics reporting immediately when disabled. Local
  mode (Skip sign-in) does not report to TapDB.
- Mobile immediately unlinks the account and stops reports explicitly triggered
  by Cindy. An already initialized native SDK cannot be uninitialized; fully quit
  and relaunch the app to keep the SDK uninitialized.

Implementation: [Desktop consent and settings](../apps/desktop/src/main/analyticsSettingsService.ts),
[Desktop SDK](../apps/desktop/src/renderer/analytics/tapdbClient.ts),
[Mobile consent](../apps/mobile/src/analytics/analyticsConsentStore.ts), and
[Mobile SDK](../apps/mobile/src/analytics/mobileTapdb.ts).

Online heartbeats and diagnostic logs are separate mechanisms, unaffected by the
usage statistics switch. Desktop sends heartbeats to Cindy services only during a
verified cloud sign-in (account ID, platform, and version); local mode sends none.
Desktop native crash dumps stay local and are never uploaded automatically.
Diagnostic logs can be uploaded manually. Log uploads require privacy consent. See the
[heartbeat implementation](../apps/desktop/src/main/heartbeatService.ts) and
log redaction code in `apps/desktop/src/main/logger.ts`.

**Automatic structured diagnostics (Desktop and Mobile).** The **Send crash and
error diagnostics automatically** switch covers crash log backfill and redacted
structured error events. It is off by default in stable releases and on by default
in pre-release builds such as Beta, Canary, and TestFlight, where it can be turned
off at any time. An explicit choice always wins, and privacy consent is always
required.

- Collected: error code and category, level, error type, the app route with IDs
  removed, a redacted error summary and stack, app version, platform and OS version,
  device identifier, the account ID once signed in (as with log uploads), and
  allowlisted counts, durations, status codes, and size buckets. The local queue is
  keyed by an irreversible account digest, so events never carry over to another
  account.
- Never collected: chats, prompts, file names or contents, working-directory paths,
  URLs, email addresses, credentials, or tokens. Content Security Policy violations
  record only the directive, never the blocked address.
- Structured events use a dedicated `cindy-diag-event` topic, kept apart from the
  `cindy-client-log` topic used by crash backfill and manual log uploads. Queued
  events are cleared immediately when you turn the switch off, sign out, or switch
  accounts.
- Settings → About shows the pending count and the last batch ID, and the upload
  preview has a **Structured events** tab listing what would be sent. When a view
  crashes, users with the switch off can send a one-time error summary without
  changing the switch.

**Building from source?** You are not required to keep analytics:

- Desktop development builds do not initialize TapDB by default. Explicitly setting
  `XDT_TAPDB_DEV=1` lifts the build gate but still requires consent and the statistics
  preference. Self-packaged Desktop builds use the same analytics gates as official
  builds; you can disable analytics in Settings.
- Mobile does not initialize the SDK without injected TapDB configuration
  (`clientId` / `clientToken`). This does not mean all source builds default to off:
  the self-hosted release pipeline requires nonempty configuration, while local
  development permits empty values. See the
  `package.json` mobile scripts (`pnpm mobile:*`).


**Companions and the cloud.** When you are signed in, each companion keeps a copy of
its visible conversation, profile, memories and skills on the Cindy chat server, so it
can continue on another computer or be read while its computer is offline. A
self-hosted relay does not change this: it only carries traffic between your devices.
To keep a companion off the server, turn off **Cloud sync** in its settings on the
computer it runs on. It then runs on that computer only, uploads nothing, and your
other devices reach it through device link (including a self-hosted relay); it cannot
join group chats or move to another computer while sync is off. You can also delete
what the server already kept; files attached to messages are fully removed only once
the server supports deleting them. Turning sync back on uploads the profile again and
syncs only conversations from then on. Node Host companions do not offer the switch.
See `apps/desktop/src/shared/companionCloudSync.ts`.
