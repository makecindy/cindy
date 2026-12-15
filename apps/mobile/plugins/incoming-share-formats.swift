  private func parseProvider(_ provider: NSItemProvider) async -> SharePayload? {
    var isSafariPreprocessingEnvelope = false
    if provider.hasItemConformingToTypeIdentifier(UTType.propertyList.identifier),
       let value = await loadShareItem(provider, identifier: UTType.propertyList.identifier) as? [String: Any],
       let page = value[NSExtensionJavaScriptPreprocessingResultsKey] as? [String: Any] {
      isSafariPreprocessingEnvelope = true
      if let url = page["url"] as? String, !url.isEmpty {
        let text = [page["title"] as? String, url, page["selection"] as? String]
          .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
        return SharePayload(type: .text, value: text, mimeType: "text/plain", metadata: nil)
      }
    }
    if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
      if let file = await loadSharePayload(provider, identifier: UTType.fileURL.identifier) { return file }
      let copied: SharePayload? = await withCheckedContinuation { continuation in
        provider.loadFileRepresentation(forTypeIdentifier: UTType.fileURL.identifier) { url, error in
          if let error {
            NSLog("[CindyShare] loadFileRepresentation(public.file-url) failed (%ld)", (error as NSError).code)
          }
          continuation.resume(returning: url.flatMap { self.copyAndProcessFile(url: $0, type: self.fileShareType($0)) })
        }
      }
      if let copied { return copied }
    }
    let formats: [(UTType, ShareType)] = [(.movie, .video), (.audio, .audio), (.directory, .file)]
    for (format, kind) in formats where provider.hasItemConformingToTypeIdentifier(format.identifier) {
      if let file = await loadShareFile(provider, format: format, kind: kind) { return file }
    }
    let hasURLOrPlainText = provider.hasItemConformingToTypeIdentifier(UTType.url.identifier)
      || provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)
    if let file = await loadShareFile(
      provider,
      format: .data,
      kind: .file,
      excludePlainText: true,
      excludeImages: true,
      excludeRichTextPreviews: hasURLOrPlainText,
      excludePropertyLists: isSafariPreprocessingEnvelope
    ) { return file }
    if let image = await loadShareFile(provider, format: .image, kind: .image, includeAbstract: false) { return image }
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      let value = await loadShareItem(provider, identifier: UTType.url.identifier)
      let text = (value as? String) ?? (value as? Data).flatMap { String(data: $0, encoding: .utf8) }
      func linkPayload(_ url: URL?) -> SharePayload? {
        guard let url, url.scheme != nil, !url.isFileURL else { return nil }
        return SharePayload(type: .url, value: url.absoluteString, mimeType: "text/uri-list", metadata: nil)
      }
      if let payload = linkPayload((value as? URL) ?? text.flatMap(URL.init(string:))) { return payload }
      if let bytes = await loadShareData(provider, identifier: UTType.url.identifier),
         let payload = linkPayload(URL(dataRepresentation: bytes, relativeTo: nil)) { return payload }
    }
    if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
       let image = await loadShareFile(provider, format: .image, kind: .image) { return image }
    if provider.registeredTypeIdentifiers.contains(UTType.data.identifier) {
      let file: SharePayload? = await withCheckedContinuation { continuation in
        provider.loadFileRepresentation(forTypeIdentifier: UTType.data.identifier) { url, error in
          if let error {
            NSLog("[CindyShare] loadFileRepresentation(public.data) failed (%ld)", (error as NSError).code)
          }
          continuation.resume(returning: url.flatMap { self.copyAndProcessFile(url: $0, type: self.fileShareType($0)) })
        }
      }
      if let file { return file }
    }
    if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      enum PlainTextItem { case file(SharePayload); case text(String) }
      let loaded: PlainTextItem? = await withCheckedContinuation { continuation in
        provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { value, error in
          if let error {
            NSLog("[CindyShare] loadItem(public.plain-text) failed (%ld)", (error as NSError).code)
          }
          if let url = value as? URL, url.isFileURL,
             let file = self.copyAndProcessFile(url: url, type: .file) {
            continuation.resume(returning: .file(file))
            return
          }
          let text = (value as? String) ?? (value as? NSAttributedString)?.string
            ?? (value as? Data).flatMap { String(data: $0, encoding: .utf8) }
          if let text, !text.isEmpty {
            continuation.resume(returning: .text(text))
            return
          }
          continuation.resume(returning: nil)
        }
      }
      switch loaded {
      case .file(let file): return file
      case .text(let text): return SharePayload(type: .text, value: text, mimeType: "text/plain", metadata: nil)
      case nil: break
      }
    }
    for identifier in provider.registeredTypeIdentifiers {
      guard let type = UTType(identifier), type.conforms(to: .plainText),
            let data = await loadShareData(provider, identifier: identifier) else { continue }
      let encoding: String.Encoding
      switch type {
      case .utf16PlainText:
        let hasBOM = data.starts(with: [0xff, 0xfe]) || data.starts(with: [0xfe, 0xff])
        encoding = hasBOM ? .utf16 : .utf16LittleEndian
      case .utf16ExternalPlainText:
        encoding = .utf16
      default:
        encoding = .utf8
      }
      if let text = String(data: data, encoding: encoding), !text.isEmpty {
        return SharePayload(type: .text, value: text, mimeType: "text/plain", metadata: nil)
      }
    }
    if let file = await loadShareFile(provider, format: .data, kind: .file, excludePropertyLists: isSafariPreprocessingEnvelope) { return file }
    NSLog("[CindyShare] unhandled provider types=%@", provider.registeredTypeIdentifiers.joined(separator: ","))
    return nil
  }

  nonisolated private func isAuxiliaryUnsupportedProvider(_ provider: NSItemProvider) -> Bool {
    let exportable: [UTType] = [.data, .url, .text, .directory, .propertyList]
    return !provider.registeredTypeIdentifiers.contains { identifier in
      guard let type = UTType(identifier) else { return false }
      return exportable.contains { type.conforms(to: $0) }
    }
  }

  private func loadShareItem(_ provider: NSItemProvider, identifier: String) async -> NSSecureCoding? {
    await withCheckedContinuation { continuation in
      provider.loadItem(forTypeIdentifier: identifier, options: nil) { value, _ in
        continuation.resume(returning: value)
      }
    }
  }

  private func loadShareData(_ provider: NSItemProvider, identifier: String) async -> Data? {
    await withCheckedContinuation { continuation in
      provider.loadDataRepresentation(forTypeIdentifier: identifier) { data, _ in
        continuation.resume(returning: data)
      }
    }
  }

  private func loadShareFile(_ provider: NSItemProvider, format: UTType, kind: ShareType, excludePlainText: Bool = false, excludeImages: Bool = false, includeAbstract: Bool = true, excludeRichTextPreviews: Bool = false, excludePropertyLists: Bool = false) async -> SharePayload? {
    let textPreviews = [UTType.plainText, .utf8PlainText, .utf16PlainText, .utf16ExternalPlainText]
      .map(\.identifier)
    let richTextPreviews = [UTType.rtf.identifier, UTType.html.identifier, UTType.flatRTFD.identifier, "public.xhtml"]
    let identifiers = provider.registeredTypeIdentifiers.filter {
      let type = UTType($0)
      return type?.conforms(to: format) == true && type?.conforms(to: .url) != true
        && (includeAbstract || $0 != format.identifier)
        && (!excludePlainText || !textPreviews.contains($0))
        && (!excludeRichTextPreviews || !richTextPreviews.contains($0))
        && (!excludePropertyLists || type?.conforms(to: .propertyList) != true)
        && (!excludeImages || ($0 != UTType.data.identifier && type?.conforms(to: .image) != true))
    }
    for identifier in identifiers {
      var file: SharePayload?
      if identifier != UTType.image.identifier {
        file = await withCheckedContinuation { continuation in
          provider.loadFileRepresentation(forTypeIdentifier: identifier) { url, _ in
            continuation.resume(returning: url.flatMap { self.copyAndProcessFile(url: $0, type: kind) })
          }
        }
      }
      if let file { return file }
      if let file = await loadSharePayload(provider, identifier: identifier, kind: kind) { return file }
    }
    return nil
  }

  private func parseEncodedFileURL(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if let url = URL(string: trimmed), url.isFileURL { return url }
    if trimmed.hasPrefix("/") { return URL(fileURLWithPath: trimmed) }
    return nil
  }

  private func loadSharePayload(_ provider: NSItemProvider, identifier: String, kind: ShareType? = nil) async -> SharePayload? {
    func receive(_ value: NSSecureCoding?) -> SharePayload? {
      let encodedURL: URL? = identifier == UTType.fileURL.identifier
        ? ((value as? String).flatMap(self.parseEncodedFileURL)
          ?? (value as? Data).flatMap { String(data: $0, encoding: .utf8) }.flatMap(self.parseEncodedFileURL))
        : nil
      if let url = (value as? URL) ?? encodedURL {
        return self.copyAndProcessFile(url: url, type: kind ?? self.fileShareType(url))
      }
      guard let kind, let data = (value as? Data) ?? (value as? UIImage)?.pngData() else {
        return nil
      }
      let isRenderedImage = value is UIImage
      var type = isRenderedImage ? UTType.png : UTType(identifier)
      if !isRenderedImage, identifier == UTType.image.identifier {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let identifier = CGImageSourceGetType(source),
              let imageType = UTType(identifier as String), imageType.conforms(to: .image) else { return nil }
        type = imageType
      }
      let ext = type?.preferredFilenameExtension ?? "bin"
      let suggested = provider.suggestedName.map { URL(fileURLWithPath: $0).lastPathComponent } ?? UUID().uuidString
      let name = suggested.isEmpty || suggested == "." || suggested == ".." ? UUID().uuidString : suggested
      let filename = isRenderedImage ? (name as NSString).deletingPathExtension + ".png"
        : (name as NSString).pathExtension.isEmpty ? name + "." + ext : name
      return self.saveDataToAppGroup(data: data, fileName: filename, type: kind, mimeType: type?.preferredMIMEType)
    }
    let payload: SharePayload? = await withCheckedContinuation { continuation in
      provider.loadItem(forTypeIdentifier: identifier, options: nil) { value, _ in
        continuation.resume(returning: receive(value))
      }
    }
    if let payload { return payload }
    guard let kind, let type = UTType(identifier), !type.conforms(to: .audiovisualContent),
          !type.conforms(to: .directory), !type.conforms(to: .url),
          let data = await loadShareData(provider, identifier: identifier) else { return nil }
    return receive(data as NSData)
  }

  private func fileShareType(_ url: URL) -> ShareType {
    guard url.isFileURL else { return .file }
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    let resolved = url.resolvingSymlinksInPath()
    let type = (try? resolved.resourceValues(forKeys: [.contentTypeKey]))?.contentType
      ?? UTType(filenameExtension: url.pathExtension)
      ?? UTType(filenameExtension: resolved.pathExtension)
    if type?.conforms(to: .image) == true { return .image }
    if type?.conforms(to: .movie) == true { return .video }
    if type?.conforms(to: .audio) == true { return .audio }
    if url.pathExtension.isEmpty,
       let source = CGImageSourceCreateWithURL(resolved as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
       let identifier = CGImageSourceGetType(source),
       UTType(identifier as String)?.conforms(to: .image) == true { return .image }
    return .file
  }

  nonisolated private func cleanupSharedPayloads(_ payloads: [SharePayload]) {
    for payload in payloads where payload.type != .text && payload.type != .url && payload.value.hasPrefix("file://") {
      if let url = URL(string: payload.value), url.deletingLastPathComponent().lastPathComponent.hasPrefix("cindy-share-") {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
      }
    }
  }

  private static func copyRegularFile(from url: URL, to destinationURL: URL) throws -> Bool {
    let resolved = url.resolvingSymlinksInPath()
    let values = try? resolved.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey])
    guard values?.isRegularFile == true else { return false }
    do {
      try FileManager.default.copyItem(at: resolved, to: destinationURL)
    } catch {
      try streamCopyFile(from: resolved, to: destinationURL)
    }
    return true
  }

  private static func streamCopyFile(from source: URL, to destination: URL) throws {
    guard let input = InputStream(url: source),
          let output = OutputStream(url: destination, append: false) else {
      throw POSIXError(.EIO)
    }
    input.open()
    output.open()
    defer {
      input.close()
      output.close()
    }
    let chunkSize = 64 * 1024
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { buffer.deallocate() }
    while input.hasBytesAvailable {
      let readCount = input.read(buffer, maxLength: chunkSize)
      if readCount < 0 {
        throw input.streamError ?? POSIXError(.EIO)
      }
      if readCount == 0 { break }
      var writtenTotal = 0
      while writtenTotal < readCount {
        let written = output.write(buffer.advanced(by: writtenTotal), maxLength: readCount - writtenTotal)
        if written <= 0 {
          throw output.streamError ?? POSIXError(.EIO)
        }
        writtenTotal += written
      }
    }
    if let err = input.streamError { throw err }
    if let err = output.streamError { throw err }
  }
