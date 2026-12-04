const fs = require("node:fs");
const path = require("node:path");
const strings = require("./incoming-share-strings.json");

// Runs after the file-ownership patch. Keep the upstream launch strategy, but
// never finish the extension before knowing whether it opened the containing app.
function patchShareFeedback(source) {
  const replace = (from, to, count = 1) => {
    if (source.split(from).length - 1 !== count) {
      throw new Error(
        "expo-sharing template changed; review incoming-share feedback patch",
      );
    }
    source = source.split(from).join(to);
  };
  replace(
    "  private var shareStarted = false",
    "  private var shareStarted = false\n  private var shareClosed = false\n  private var openResultHandled = false\n  private var cancellingShare = false\n  private var savedSnapshot: Data? = nil",
  );
  // Alerts need a presenter that is already on screen (including very fast failures).
  replace("viewWillAppear", "viewDidAppear", 3);
  replace(
    "    handleShare()\n    super.viewDidAppear(animated)",
    "    super.viewDidAppear(animated)\n    handleShare()",
  );
  // Reception has no editable post or send action. A regular UIKit controller
  // avoids flashing SLComposeServiceViewController's misleading Post editor.
  replace("import Social\n", "");
  replace("class ShareIntoViewController: SLComposeServiceViewController {", "class ShareIntoViewController: UIViewController {");
  replace(`  override func didSelectPost() {
    // This is called if the standard Apple UI "Post" button is pressed.
    // Since we are redirecting immediately in viewDidAppear, should never be reached,
    // but good to have.
    handleShare()
  }`, `  override func viewDidLoad() {
    super.viewDidLoad()
    showShareProgress()
  }`);
  replace(
    "      self.extensionContext?.completeRequest(returningItems: nil)",
    '      NSLog("[CindyShare] invalid extension input")\n      showShareFeedback(received: false, messageKey: "unreadableMessage")',
  );
  replace(
    "      if !payload.isEmpty {",
    "      guard !shareClosed else {\n        cleanupSharedPayloads(payload)\n        return\n      }\n      if !payload.isEmpty {",
  );
  replace(
    "          self.close()\n          return",
    "          cleanupSharedPayloads(payload)\n          showShareFeedback(received: false, messageKey: \"storageMessage\")\n          return",
  );
  replace(
    "        self.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)",
    '        NSLog("[CindyShare] no shareable payload")\n        showShareFeedback(received: false, messageKey: "unreadableMessage")',
  );
  replace(
    "    openURL(url)\n    self.close()",
    `    // Some hosts never call the open completion. Bound the wait without retrying.
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
      self?.finishOpening(opened: false)
    }
    openURL(url)`,
  );
  replace(
    "        application.open(url, options: [:], completionHandler: nil)",
    `        application.open(url, options: [:]) { [weak self] opened in
          DispatchQueue.main.async { self?.finishOpening(opened: opened) }
        }
        return`,
  );
  replace(
    "      responder = responder?.next\n    }\n  }",
    "      responder = responder?.next\n    }\n    finishOpening(opened: false)\n  }",
  );
  replace(
    "  private func close() {",
    `  func didSelectCancel() {
    guard !shareClosed, !cancellingShare else { return }
    guard let snapshot = savedSnapshot else {
      close()
      return
    }

    cancellingShare = true
    openResultHandled = true
    let group = appGroupId
    let finish: (Result<Bool, Error>) -> Void = { [weak self] result in
      guard let self else { return }
      self.cancellingShare = false
      switch result {
      case .success:
        // The main app may already hold this batch in memory. Leave file
        // reclamation to the main app once it invalidates the cancelled snapshot.
        self.savedSnapshot = nil
        self.close()
      case .failure:
        // Keep the snapshot and Cancel action available if the App Group
        // is unavailable. Lock contention with the app waits off-main below.
        NSLog("[CindyShare] could not cancel saved share")
      }
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let result = Result {
        try IncomingShareSlot.withStorage(group: group) { storage in
          try IncomingShareSlot.cancel(snapshot, in: storage)
        }
      }
      DispatchQueue.main.async { finish(result) }
    }
  }

  private func close() {
    guard !shareClosed else { return }
    shareClosed = true`,
  );
  const swiftStrings = Object.entries(strings)
    .map(
      ([locale, values]) =>
        `    ${JSON.stringify(locale)}: [${Object.entries(values)
          .map(
            ([key, value]) =>
              `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
          )
          .join(", ")}]`,
    )
    .join(",\n");
  return (
    source +
    "\n" +
    fs
      .readFileSync(
        path.join(__dirname, "incoming-share-feedback.swift"),
        "utf8",
      )
      .replace("/* LOCALIZED_STRINGS */", swiftStrings)
  );
}

module.exports = { patchShareFeedback };
