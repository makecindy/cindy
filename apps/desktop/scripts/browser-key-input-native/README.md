# Embedded browser keyboard regression

Run from the repository root with the already installed Electron and esbuild:

    node apps/desktop/scripts/browser-key-input-native/run.mjs

Typecheck the real main-process graph and this harness from apps/desktop:

    node scripts/typecheck-shard.mjs scripts/browser-key-input-native/tsconfig.json

The runner creates a persistent sibling browser-key-input-20261209/native-* directory. Its profile, caches, logs and crash directory are all separate from Cindy. It starts one hidden anonymous Electron window and a real webview guest, blocks network requests, denies permissions and never requests the application single-instance lock. It does not import the production bootstrap, account store or database. The process has a bounded timeout and only its own child can be terminated by the runner.

Linux requires an existing graphical display server, including for hidden windows. The runner forwards DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR and XAUTHORITY when set, while keeping application/account environment variables excluded. It does not start a display server or disable Electron sandboxing.

Production implementations under test: RsbWebviewBackend, RsbWebviewAutomation, TabRegistry and RecipeBrowserSessions. The harness reports its own anonymous guest directly into the real registry; it does not exercise the production renderer registration bridge or connect to production MCP. runtime-exports.ts selects the actual recipe/resource exports without loading the unrelated managed-browser startup graph. No input behavior is stubbed in the native run. Unit tests separately cover the public MCP routing and the actual page translator.

Assertions cover snapshot refs, Enter versus Shift+Enter, appended text, native insertParagraph/insertLineBreak events, two-item unordered/ordered lists made with normal page toolbar clicks, cancelled keydown/beforeinput, a target replaced during keydown, and rejected raw CDP keyboard operations with unchanged content. Screenshots and read-only HTML/text/event receipts are saved beside source hashes and the Electron/bundle hashes.

## Input contract

For rsb-webview, use act with request.kind=press and a string request.key, for example Enter or Shift+Enter. Use the ref from a fresh snapshot. Plain type replaces the content; type with slowly=true appends at the current caret. After a toolbar command, position the caret explicitly with End before Enter if the command moved it. Read back the resulting text and structure. The anonymous fixture retains Chromium's trailing placeholder br after appended text; the assertions preserve and distinguish it from paragraph structure.

The native dispatch sequence retains the owning webContents receiver, validates the target before input and again after keydown, supplies the Enter char event without control/alt/meta, and releases keyUp in a finally block. Cancellation is handled by Chromium, not bypassed by synthetic DOM writes.

Raw CDP Input.dispatchKeyEvent/Input.insertText (including cdp type) explicitly fail on rsb-webview. These low-level calls previously returned success without reliable input delivery to an embedded guest. This restriction does not change the managed-browser backend. No generic bridge, clipboard path or DOM-writing fallback is added.

This is isolated component/native verification, not a signed app build, deployed-client acceptance or validation of any third-party business editor.
