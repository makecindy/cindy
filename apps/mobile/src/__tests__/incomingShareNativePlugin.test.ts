import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AndroidConfig } from "expo/config-plugins";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  patchShareExtension,
  resolveShareScheme,
  applyOpenWithDocumentTypes,
  OPEN_WITH_DOCUMENT_TYPES,
} = require("../../plugins/with-incoming-share-files.js");
const template = readFileSync(
  join(
    dirname(require.resolve("expo-sharing/package.json")),
    "plugin/template-files/ios/ShareIntoViewController.swift",
  ),
  "utf8",
);

it("runs the generated Swift launch and feedback behavior", ({ skip }) => {
  const script = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../scripts/test-incoming-share-feedback.mjs",
  );
  const started = performance.now();
  console.info("[share-feedback] START harness (timeout=150000ms)");
  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 150_000,
    killSignal: "SIGKILL",
  });
  console.info(
    `[share-feedback] END harness (${Math.round(performance.now() - started)}ms, status=${result.status}, error=${(result.error as NodeJS.ErrnoException | undefined)?.code ?? "none"})`,
  );
  if (result.error) throw result.error;
  if (result.status === 77) return skip();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("PASS: generated Swift share feedback");
}, 180_000);

describe("incoming share native file ownership", () => {
  it("isolates both file-copy and raw-image paths without changing display names", () => {
    const patched = patchShareExtension(template);
    expect(
      patched.match(/"cindy-share-" \+ UUID\(\).uuidString/g),
    ).toHaveLength(2);
    expect(patched.match(/createDirectory\(at: directory/g)).toHaveLength(2);
    expect(
      patched.match(/directory.appendingPathComponent\(fileName\)/g),
    ).toHaveLength(2);
    expect(patched).not.toContain("removeItem(at: destinationURL)");
    expect(patched).toContain("guard !shareStarted else { return }");
    expect(patched).toContain(
      "try IncomingShareSlot.write(encoded, group: appGroupId)",
    );
    expect(patched).toContain("guard saveToUserDefaults(payload) else");
    expect(patched).toContain("enum IncomingShareSlot");
    expect(patched).not.toContain("userDefaults.set(encoded");
  });

  it("fails prebuild when upstream changes the copy contract", () => {
    expect(() =>
      patchShareExtension(
        template.replaceAll(
          "containerURL.appendingPathComponent(fileName)",
          "newCopyStrategy()",
        ),
      ),
    ).toThrow("expo-sharing template changed");
  });

  it("keeps the extension alive until launch succeeds or the user dismisses feedback", () => {
    const patched = patchShareExtension(template);
    expect(patched).not.toContain("openURL(url)\n    self.close()");
    expect(patched).toContain(
      "application.open(url, options: [:]) { [weak self] opened in",
    );
    expect(patched).toContain("self?.finishOpening(opened: opened)");
    expect(patched).toContain(
      "DispatchQueue.main.asyncAfter(deadline: .now() + 3)",
    );
    expect(patched).toContain(
      "guard !shareClosed, !openResultHandled else { return }",
    );
    expect(patched).toContain(
      "super.viewDidAppear(animated)\n    handleShare()",
    );
    expect(patched).toContain(
      "guard !shareClosed else {\n        cleanupSharedPayloads(payload)\n        return\n      }\n      if !payload.isEmpty",
    );
    expect(patched).toContain("func didSelectCancel()");
    expect(patched.match(/showShareFeedback\(received: false, messageKey:/g)).toHaveLength(
      3,
    );
    expect(patched.match(/completeRequest\(returningItems:/g)).toHaveLength(1);
    expect(patched).toContain(
      "guard saveToUserDefaults(payload) else {\n          cleanupSharedPayloads(payload)\n          showShareFeedback(received: false, messageKey: \"storageMessage\")",
    );
    expect(patched).toContain("NSFileCoordinator().coordinate(readingItemAt: url, options: []");
    expect(patched).toContain("streamCopyFile(from: resolved, to: destinationURL)");
    expect(patched).toContain("try? FileManager.default.removeItem(at: directory)");
  });

  it("keeps Android share intake alive across split-screen size changes and rotation", async () => {
    const { manifest } = await AndroidConfig.Manifest.readAndroidManifestAsync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../modules/cindy-incoming-share/android/src/main/AndroidManifest.xml",
      ),
    );
    const intake = manifest.application?.flatMap((app) => app.activity ?? [])
      .find((activity) => activity.$["android:name"] === "app.cindy.incomingshare.IncomingShareActivity");
    expect(intake?.$["android:configChanges"]?.split("|").sort()).toEqual([
      "keyboardHidden",
      "orientation",
      "screenLayout",
      "screenSize",
      "smallestScreenSize",
    ]);
  });

  it("resolves Android deep-link scheme from Expo config without hardcoding one region", () => {
    expect(resolveShareScheme({ scheme: "cindycn" })).toBe("cindycn");
    expect(resolveShareScheme({ scheme: ["cindydev", "cindy"] })).toBe("cindydev");
    expect(resolveShareScheme({})).toBe("cindy");
  });

  it("declares iOS Open-With document types that the Files menu lists, with Alternate rank and no audio/video/generic binary", () => {
    const existingEntry = {
      CFBundleTypeName: "Custom",
      LSHandlerRank: "Alternate",
      LSItemContentTypes: ["com.example.custom"],
    };
    const once = applyOpenWithDocumentTypes({ CFBundleDocumentTypes: [existingEntry] });
    const twice = applyOpenWithDocumentTypes(once);

    expect(twice).toEqual(once);
    expect(once.LSSupportsOpeningDocumentsInPlace).toBe(true);
    expect(once.CFBundleDocumentTypes[0]).toEqual(existingEntry);

    const managed = once.CFBundleDocumentTypes.slice(1);
    expect(managed).toHaveLength(OPEN_WITH_DOCUMENT_TYPES.length);
    for (const entry of managed) {
      expect(entry.LSHandlerRank).toBe("Alternate");
      expect(entry.LSItemContentTypes.length).toBeGreaterThan(0);
    }

    const allUtis = managed.flatMap((entry: { LSItemContentTypes: string[] }) => entry.LSItemContentTypes);
    expect(allUtis).toContain("com.adobe.pdf");
    expect(allUtis).toContain("org.openxmlformats.wordprocessingml.document");
    expect(allUtis).toContain("org.openxmlformats.spreadsheetml.sheet");
    expect(allUtis).toContain("org.openxmlformats.presentationml.presentation");
    expect(allUtis).toContain("public.plain-text");
    expect(allUtis).toContain("net.daringfireball.markdown");
    expect(allUtis).toContain("public.json");
    expect(allUtis).toContain("public.source-code");
    expect(allUtis).toContain("public.image");
    expect(allUtis).toContain("public.zip-archive");

    for (const disallowed of [
      "public.item",
      "public.data",
      "public.content",
      "public.audio",
      "public.movie",
      "public.audiovisual-content",
      "public.executable",
      "com.apple.application",
    ]) {
      expect(allUtis).not.toContain(disallowed);
    }
  });

  it("embeds complete localized feedback in the extension, without relying on the JS app", () => {
    const strings = require("../../plugins/incoming-share-strings.json");
    expect(Object.keys(strings).sort()).toEqual([
      "de",
      "en",
      "es",
      "fr",
      "id",
      "ja",
      "ko",
      "pt-BR",
      "pt-PT",
      "zh-Hans",
      "zh-Hant",
    ]);
    for (const values of Object.values(strings) as Array<
      Record<string, string>
    >) {
      expect(Object.keys(values).sort()).toEqual([
        "cancel",
        "done",
        "failedMessage",
        "failedTitle",
        "receivedMessage",
        "receivedTitle",
        "receiving",
        "storageMessage",
        "tooManyMessage",
        "tooManyTitle",
        "unreadableMessage",
      ]);
      expect(
        Object.values(values).every((value) => value.trim().length > 0),
      ).toBe(true);
    }
    const patched = patchShareExtension(template);
    expect(patched).not.toContain("/* LOCALIZED_STRINGS */");
    expect(patched).toContain("UIAlertController(");
    expect(patched).toContain("preferredStyle: .alert");
  });

  it("fails prebuild if upstream changes its launch lifecycle", () => {
    expect(() =>
      patchShareExtension(
        template.replace("    self.close()\n  }", "    finishEarly()\n  }"),
      ),
    ).toThrow("expo-sharing template changed");
  });
});

it("preserves original exports ahead of previews and copies temporary URLs within callbacks", ({ skip }) => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/test-incoming-share-formats.mjs");
  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 150_000, killSignal: "SIGKILL",
  });
  if (result.error) throw result.error;
  if (result.status === 77) return skip();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("PASS: concrete Markdown/source files and plain text previews");
  expect(result.stdout).toContain("PASS: original documents/videos beat thumbnails; real images remain images");
  expect(result.stdout).toContain("PASS: web URL survives its image thumbnail");
  expect(result.stdout).toContain("PASS: concrete property lists beat previews; Safari preprocessing remains text");
  expect(result.stdout).toContain("PASS: concrete images beat source URLs; abstract thumbnails remain previews");
  expect(result.stdout).toContain("PASS: unreadable account-boundary fence survives process restart and recovery");
  expect(result.stdout).toContain("PASS: failed rejection removal retains retry state until durable recovery");
  expect(result.stdout).toContain("PASS: Data-encoded file URLs preserve originals within provider callbacks");
  expect(result.stdout).toContain("PASS: unnamed abstract image bytes preserve concrete extensions and MIME");
  expect(result.stdout).toContain("PASS: temporary file URL copied inside provider callback");
  expect(result.stdout).toContain("PASS: unreadable public.file-url falls back to loadFileRepresentation and preserves image type");
  expect(result.stdout).toContain("PASS: bare path file-url, plain-text file URL, public.data file over text preview, and symlink/stream copy");
  expect(result.stdout).toContain("PASS: durable exact-snapshot rejection, retry and replacement");
  expect(result.stdout).toContain("PASS: iOS open-file intake copies Inbox and external files, enforces sandbox/budget boundaries, and rolls back on failure");
  expect(result.stdout).toContain("PASS: iOS open-file intake accepts the system tmp/<bundle>-Inbox copy and still rejects other tmp, Library and traversal paths");
}, 180_000);
