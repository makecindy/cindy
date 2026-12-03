# Teammate communication notifications

Incoming teammate replies carry the teammate's name and avatar in iOS communication
notifications. The OS supplies the Cindy app badge, layout, light/dark styling and
notification-preview privacy behavior. Ordinary task events keep their existing semantics.

## Wire contract and server prerequisite

The client adds optional `NotifyPayload.sender` to `session-done` only:

```ts
sender?: {
  id: string; // 64 hex characters, SHA-256 of device id + Bot id
  avatar?: {
    kind: 'jpeg' | 'symbol' | 'preset';
    value: string;
  };
};
```

The existing `title` supplies the sender name. The existing `collapseId` supplies the
conversation identifier, and `deepLink` retains teammate chat routing. Thumbnail generation
reads only the profile's managed avatar; it has a 150 ms budget and creates no persistent
cache or public URL. Presets are `cindy`, `dash`, and `lizi`; symbols are one grapheme with
at most 32 UTF-16 code units. JPEG base64 is at most 2048 characters and generated at
72×72 or smaller. No avatar value is interpreted as a URL or path on the phone.

The independently maintained server requires these coordinated changes before this feature
can appear on devices:

1. Extend its local `packages/device-link-protocol` with the same optional sender shape.
2. In `device-link-server/src/device-link/notify.ts`, validate and retain the sender on
   `session-done`. Require the 64-character hex identity; whitelist avatar kinds and presets,
   bound symbols and base64, and ignore malformed optional enrichment while preserving the
   valid original notification. Never accept arbitrary URLs or local file paths.
3. In `services/pushSender.ts`, copy a valid sender into APNs custom data and set
   `aps['mutable-content'] = 1`. Keep alert, sound, category, deepLink, collapse and thread id.
4. Measure the final serialized APNs body in UTF-8 against 4096 bytes. If enrichment exceeds
   the budget, remove the avatar first, then sender and mutable-content if necessary, keeping
   the original message deliverable. Include maximum-length CJK/emoji and JSON-escaping cases
   in the server's existing notify and pushSender tests.

The current server strips unknown fields and does not set mutable-content. A client-only
change therefore continues delivering ordinary notifications but cannot activate the new
appearance. Server support is a deployment prerequisite, not evidence supplied by client
type checks or a native compile.

## What the desktop can confirm about delivery

The boundaries below describe the repository implementation, not a particular deployed
service or a live delivery test (see [#11842](https://github.com/makecindy/cindy/issues/11842)). Request submission, push-provider acceptance,
phone receipt and OS presentation are separate outcomes; none proves human reading.

| Path and maintained source | Observable result | What it does not confirm |
| --- | --- | --- |
| Device Link [`DeviceLinkClient.sendNotify`](../packages/device-link/src/client.ts) | `false` when offline or the server has not advertised notify support; otherwise it calls `sendEnvelope` and returns `true`. | `true` does not await a server, APNs/FCM or phone acknowledgment. The envelope request ID is not a delivery receipt. |
| Agent-Net relay [`POST /api/agent-net/notify`](../packages/agent-net-relay/src/server.ts) | Awaits the injected `RelayOptions.notify` callback; a callback exception becomes `502 NOTIFICATION_DELIVERY_FAILED`. A completed callback leads to `202 {accepted: true}`. | `accepted` is not necessarily push-provider acceptance: a callback returning `invalidToken` can remove the still-matching token registration and still reach the same 202 response. It does not prove phone receipt or OS presentation. |
| HTTP [`createNotificationBridge`](../packages/agent-net-relay/src/notificationBridge.ts) | POSTs to the operator-configured URL with bearer authentication; cancels the response body and checks HTTP 2xx only. A non-2xx response throws `NOTIFICATION_DELIVERY_FAILED`. | The bridge does not parse a provider outcome in the response body or return `invalidToken` to the relay. Its successful return cannot establish downstream delivery. |

The HTTP bridge is a **sender**, not the receiving push service. Both the
[CLI relay](../packages/agent-net-relay/src/cli.ts) and Desktop's
[embedded relay](../apps/desktop/src/main/device-link/selfHostedRelayRuntime.ts) wire it
into the relay callback. Its receiving implementation depends on the operator's configuration;
the bridge alone does not identify that implementation. In contrast, the official Device Link
notification frame is handled by the independently maintained server paths listed in
[Wire contract and server prerequisite](#wire-contract-and-server-prerequisite). Those paths
are source-navigation references, not a statement about the deployed service's version.

### Event identity is not an attempt or delivery receipt

The optional `NotifyPayload.notificationId` identifies a notification event. When a stable
event ID is available, retries reuse that identity; it is not a distinct attempt ID.
The [notification-dismissal contract](dev-rules/protocol-compatibility/mobile-notification-dismissals.md)
describes `notification-dismissals/query`: it returns which requested IDs have been retired
by business handling, not which notifications were delivered or displayed. A hit does not
prove prior presentation, and a miss does not prove non-delivery. That contract also records
its release and real-device verification limits.

Neither `sendNotify` nor the Agent-Net notify endpoint above exposes an authenticated,
per-notification outcome query distinguishing provider acceptance, device receipt and OS
presentation. A caller that needs an acknowledgment before clearing a pending allowance
alert cannot use local enqueue, `true`, HTTP 2xx or `accepted: true` as that acknowledgment.
Conversely, missing acknowledgment is not evidence that delivery failed and is not, by
itself, a reason for unbounded retries. This documentation adds no receipt API, pending-alert
state change or retry policy; identifying any additional receiving-service contract still
requires confirmation from its maintainer.

## Native delivery and compatibility

`with-communication-notifications` generates a notification service extension for the
resolved app bundle identifier and records it for EAS signing. The extension donates an
incoming `INSendMessageIntent`, then updates the original notification content. Donation or
update errors and extension expiry deliver the original notification exactly once. No
contacts permission, app-account credentials or network avatar fetch is needed.

Deploy the compatible server first, then the desktop producer and a new signed mobile
installation containing the extension. Old desktops send ordinary payloads; old servers
discard the optional sender; old mobile installations display the original alert.
No database migration or mandatory coordinated upgrade is required for existing delivery.

The native source, plugin configuration and bundled avatar assets change the shared Expo
fingerprint; both platform hashes must be checked when preparing the native release.
Do not publish this as an OTA-only feature or fake compatibility with an older runtime.
Before merge, obtain the repository's explicit cold-release review; before claiming user
delivery, verify a real APNs reply on a signed iPhone installation, including locked/unlocked
preview settings and tapping through to the teammate chat. Simulator compilation alone
does not verify notification-center rendering.

Apple reference: [Implementing communication notifications](https://developer.apple.com/documentation/usernotifications/implementing-communication-notifications).
