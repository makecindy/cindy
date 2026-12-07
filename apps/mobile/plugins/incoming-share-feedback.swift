// Appended to Expo's generated controller by with-incoming-share-feedback.js.
// UIKit's standard alert owns Light/Dark colors, Dynamic Type and accessibility.
private extension ShareIntoViewController {
  func showShareProgress() {
    // Delay the receiving overlay by 250ms (matching Android's PROGRESS_DELAY_MS)
    // so fast text/URL/single-photo shares jump straight into Cindy without flashing.
    view.backgroundColor = .clear
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
      guard let self, !self.shareClosed, self.presentedViewController == nil else { return }
      self.view.backgroundColor = .systemBackground
      let progress = UIActivityIndicatorView(style: .medium)
      progress.startAnimating()
      let label = UILabel()
      label.text = self.shareString("receiving")
      label.font = .preferredFont(forTextStyle: .body)
      label.adjustsFontForContentSizeCategory = true
      label.textColor = .label
      label.textAlignment = .center
      label.numberOfLines = 0
      let cancel = UIButton(configuration: .plain())
      cancel.setTitle(self.shareString("cancel"), for: .normal)
      cancel.addAction(UIAction { [weak self] _ in self?.didSelectCancel() }, for: .touchUpInside)
      cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
      let content = UIStackView(arrangedSubviews: [progress, label, cancel])
      content.axis = .vertical
      content.alignment = .center
      content.spacing = 12
      content.translatesAutoresizingMaskIntoConstraints = false
      self.view.addSubview(content)
      NSLayoutConstraint.activate([
        content.centerXAnchor.constraint(equalTo: self.view.centerXAnchor),
        content.centerYAnchor.constraint(equalTo: self.view.centerYAnchor),
        content.leadingAnchor.constraint(greaterThanOrEqualTo: self.view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
        content.trailingAnchor.constraint(lessThanOrEqualTo: self.view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
        label.widthAnchor.constraint(lessThanOrEqualTo: self.view.safeAreaLayoutGuide.widthAnchor, constant: -48),
      ])
    }
  }

  func finishOpening(opened: Bool) {
    guard !shareClosed, !openResultHandled else { return }
    openResultHandled = true
    if opened {
      close()
    } else {
      // The payload remains in the existing App Group slot for manual opening.
      showShareFeedback(received: true)
    }
  }

  func showShareFeedback(received: Bool, tooMany: Bool = false, messageKey: String? = nil) {
    guard !shareClosed else { return }
    let prefix = tooMany ? "tooMany" : received ? "received" : "failed"
    let alert = UIAlertController(
      title: shareString(prefix + "Title"),
      message: shareString(messageKey ?? (prefix + "Message")),
      preferredStyle: .alert
    )
    alert.addAction(UIAlertAction(title: shareString("done"), style: .default) { [weak self] _ in
      self?.close()
    })
    present(alert, animated: true)
  }

  func shareString(_ key: String) -> String {
    let locale = Bundle.preferredLocalizations(
      from: Self.shareStrings.keys.sorted(), forPreferences: Locale.preferredLanguages
    ).first ?? "en"
    return Self.shareStrings[locale]?[key] ?? Self.shareStrings["en"]![key]!
  }

  static let shareStrings: [String: [String: String]] = [
/* LOCALIZED_STRINGS */
  ]
}
