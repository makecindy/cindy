# Mobile incoming sharing (iOS & Android)

Cindy accepts system shares on both **iOS** (Share Extension via `NSItemProvider`) and **Android** (`ACTION_SEND` / `ACTION_SEND_MULTIPLE` via `IncomingShareActivity`).
Sharing opens a destination picker: a new task, an existing active task on an online computer, or an online companion with a writable conversation.
The picker shows a compact content preview (including a local image thumbnail), companion avatars and recent tasks. Search matches titles and computer names, with explicit empty results and a clear action. Selection populates the ordinary composer, preserving its existing draft (and preserving an already-open `/sessions/new` route's working directory and draft params). The user can add instructions, review uploads, and send normally.
The new-task route carries the same eligible-computer list as Home and passes `selectedDeviceId` into local attachment uploads (waiting for default-device preferences to settle before claiming the share), so V2 Agent-Net encrypted media, peer direct upload, and OSS fallback work reliably. Without a controllable online computer, the share stays unclaimed and the picker explains why. Offline companions and cached tasks from offline computers are not offered as clickable share targets.
Back cancels the unclaimed share and releases only its owned copies. The header also offers an explicit Cancel action that reports a failed release instead of leaving silently. Cancelling writes a native rejection tombstone first, so a failed slot write cannot resurrect the same share on the next launch. A share that was already presented and stays unclaimed for seven days is discarded the same way; a snapshot that has not been shown yet (sign-in, account switch) is never expired. It never dispatches a message just because an external app opened Cindy.

## Supported representations

| Source representation | Result |
| --- | --- |
| Plain text, selected text | Composer text |
| Web URL / deep link | Composer text; never automatically fetched or executed |
| Safari preprocessing result / Android browser `EXTRA_SUBJECT` + URL | Page title, URL and selection when supplied |
| Image (including `UIImage` / raw data / `content://` image stream) | Attachment; HEIC/HEIF/TIFF/BMP and extensionless raster images follow JPEG conversion; vector/source encodings (SVG/PSD/DNG) remain original files |
| Movie, audio | File attachment |
| PDF, Office, HTML/RTF, Markdown, JSON, property lists, archives | Original exported file (even when Android sends `text/plain` MIME alongside `EXTRA_STREAM`) |
| vCard, calendar, models, custom data types | Original exported file through generic data / stream adapters |
| File URL / security-scoped document / Android `content://` URI | Owned copy inside an isolated `cindy-share-<UUID>` directory, retaining a sanitized filename |
| Directory / document package (iOS) | Coordinated upload snapshot (ZIP) |
| Mixed or multiple items | Text plus attachments, preserving source order within each |

Formats describe transfer support, not a promise that every agent can interpret every format. The source app must export bytes, a file, text or a URL. Private in-app objects, protected streams and content the source does not export cannot be recovered from a share sheet.

One share accepts at most **20 file/provider items**. Oversized shares remain in the source app with an explicit localized instruction to split them. The composer retains its existing 20-attachment limit; when its tray is full the incoming batch stays unclaimed until space is available. An unreadable item or cancelled transfer rolls back all copied directories for that share rather than silently forwarding a partial set. Unsupported/offline destinations do not gain new sending privileges: normal conversation hydration and authorization still apply.

## Implementation and extension points

### Shared JS/TS layer
- `src/session/incomingShare.ts`: account-fenced mailbox (`pendingBatches` keyed by batch `id` and subscribed per destination via `useIncomingShareBatchForDestination` / `useIncomingShareBatchById`), so a batch stuck on a full/unready target or failed cancellation never deadlocks future shares. Cancelling prefers the native tombstone release and reports failure to the chooser; `expireStaleIncomingShare` drops a presented-but-unclaimed snapshot before it can reopen the chooser again.
- `src/session/IncomingShareBridge.tsx`: active on both iOS and Android; serializes foreground, deep-link (`<scheme>://expo-sharing`) and account-settlement refreshes, runs the presented-share expiry before reading the inbox, records every presented batch for that expiry, tracks presented batch IDs in a set so retained batches never re-hijack navigation, and defers background-launch reads until foreground (avoiding iOS `0xdead10cc`).
- `src/session/incomingSharePresented.ts`: per-batch `firstSeenAt` / `presentedAt` records in `AsyncStorage`, written only after the chooser is presented and cleared on claim, cancel, account change or expiry; they bound how long an ignored share can come back.
- `src/session/incomingShareNative.ts`: bridges the `CindyIncomingShare` native module on both platforms (`readSnapshot`, `readSnapshotAsync`, `clearSnapshot`, `discardSnapshot`, `rejectUnreadableSnapshot`, `getShareContainerUri`). Unknown captured bytes are never reported as acknowledged; a failed tombstone write only counts as released once the slot itself is proven cleared, because a tombstone-filtered read cannot prove it. When a cancel's tombstone was written but its slot cleanup could not be proven, the next successful read that clears through that tombstone releases the capture, so the retained batch stays claimable instead of failing every acknowledgement. A capture that a newer, durably released share already replaced is released too, so an older retained batch stays claimable instead of failing forever against the now-empty slot.
- `src/session/incomingShareCleanup.ts`: sweeps orphaned `cindy-share-<UUID>` directories older than 7 days from both Apple App Group containers and `getShareContainerUri()` (falling back to `modificationTime` on Android filesystems where `creationTime` is unavailable).
- `src/session/useIncomingShareComposer.ts`: shared handoff into new-task and existing task/companion composers with stabilized destination keys; preserves batch order across concurrent uploads and durable outbox handoff.
- `app/incoming-share.tsx`: destination discovery; pins the handed-off batch across dismissal transitions, filters out offline companions and cached tasks from offline computers, and pops cleanly to an already-open `/sessions/new` route without overwriting its params.

### iOS Share Extension
- `plugins/incoming-share-formats.swift`: ordered representation adapters. File-backed media and exported documents precede previews. Handles unreadable `public.file-url` via `loadFileRepresentation(public.file-url)` fallback, accepts UTF-8 data and bare path strings for `public.file-url`, preserves real `.txt` `URL`s under `public.plain-text` as file attachments, prioritizes file-backed `public.data` ahead of plain-text previews, resolves symlinks, and uses 64 KB `InputStream`/`OutputStream` streaming fallback instead of loading large files into RAM.
- `plugins/with-incoming-share-formats.js`: coordinates regular file reads with `NSFileCoordinator` (materializing iCloud Drive / FileProvider items) and directories with `.forUploading`, resolves symlinks, and cleans up empty directories on copy failure.
- `plugins/with-incoming-share-files.js`: App Group file ownership, activation predicate, Safari preprocessing script packaging, `CFBundleDisplayName` / `INFOPLIST_KEY_CFBundleDisplayName` set to the app display name (`config.name`), and Android `cindy_incoming_share_scheme` string resource generation.
- `plugins/with-incoming-share-feedback.js` & `plugins/incoming-share-feedback.swift`: `UIViewController` receiving progress indicator, cancel handling (cleaning up any copied `cindy-share-*` directories on cancel or slot write failure), launch confirmation, and localized fallback alerts from `plugins/incoming-share-strings.json`.
- `modules/cindy-incoming-share/ios/`: `CindyIncomingShareModule.swift` and `IncomingShareSlot.swift` (version-1 UUID snapshots, non-unlinked `flock` lock file, exact and unknown-slot account-boundary tombstones).

### Android Native Receiver
- `modules/cindy-incoming-share/android/`: self-contained Expo module (`CindyIncomingShareModule.kt`) and translucent receiver (`IncomingShareActivity.kt` with `taskAffinity=""`, `excludeFromRecents="true"`, `ACTION_SEND` + `ACTION_SEND_MULTIPLE` for `*/*`). Upstream `expo-sharing`'s Android intent receiver stays disabled so shared URLs are never auto-fetched and filenames are never written directly into `cacheDir`.
- `IncomingShareIntake.kt`: enforces the 20-item limit and a 2 GiB whole-share copy budget while retaining at least 256 MiB of free storage; blocks `file://` URIs resolving inside Cindy's private data/files/cache directories; sanitizes filenames; classifies files by MIME, extension, and header magic bytes; copies via 64 KB streaming chunks into `<filesDir>/cindy-incoming-share/cindy-share-<UUID>/`; and rolls back all directories on any failure or cancellation. Cancellation closes the active provider stream and interrupts its per-share worker, so a blocked provider cannot queue later shares behind it.
- `IncomingShareSlot.kt`: exact Android counterpart to `IncomingShareSlot.swift`, coordinating intra-process threads (`ReentrantLock`) and cross-process access (`FileChannel.lock`/`tryLock`) over `<filesDir>/cindy-incoming-share/.cindy-incoming-share.lock` with synchronous `SharedPreferences.commit()` and independent rejection tombstones.
- `IncomingShareStrings.kt` & `build.gradle`: packages `plugins/incoming-share-strings.json` as an Android asset (`incoming-share/incoming-share-strings.json`) so iOS and Android share one localized string source.
- `IncomingShareActivity.kt` hands off to `MainActivity` via `Intent(ACTION_VIEW, "<cindy_incoming_share_scheme>://expo-sharing").setPackage(packageName)`, matching `app/+native-intent.ts` and `IncomingShareBridge.tsx` across CN, Global, Dev, and Beta flavors.

### Native fingerprint
- `fingerprint.config.cjs`: hashes the share extension Swift/strings/Safari resources; `modules/cindy-incoming-share` is automatically hashed by Expo Fingerprint for both iOS and Android.

## Verification

- JS/TS: `incomingShare.test.ts`, `incomingShareBridge.test.ts`, `incomingShareCleanup.test.ts`, `incomingShareNative.test.ts`, `incomingShareScreen.test.tsx`, `useIncomingShareComposer.test.tsx`, `incomingShareNativePlugin.test.ts`, `mobileAttachmentUpload.test.ts`, `fingerprintConfig.test.ts`, and `pnpm --dir apps/mobile run typecheck`.
- iOS native harnesses: `node apps/mobile/scripts/test-incoming-share-formats.mjs` and `node apps/mobile/scripts/test-incoming-share-feedback.mjs` (compiles and executes the real Swift adapters, slot locking, and feedback/cleanup methods).
- Android native unit tests: `./gradlew :cindy-incoming-share:testDebugUnitTest` (after `expo prebuild --platform android`), exercising `IncomingShareSlot`, `IncomingShareIntake`, and `IncomingShareStrings` on JVM.

## Platform references

- [iOS Share extensions and Safari preprocessing](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/ExtensionScenarios.html)
- [iOS `NSItemProvider.loadFileRepresentation`](https://developer.apple.com/documentation/foundation/nsitemprovider/loadfilerepresentation(fortypeidentifier:completionhandler:))
- [iOS `NSFileCoordinator.ReadingOptions.forUploading`](https://developer.apple.com/documentation/foundation/nsfilecoordinator/readingoptions/foruploading)
- [Android receiving simple data from other apps](https://developer.android.com/training/sharing/receive)
