import CryptoKit
import ExpoModulesCore
import ImageIO
import UIKit
import UniformTypeIdentifiers

struct LoadedDropImage {
  let uri: String
  let fileName: String
  let mimeType: String
  let fileSize: Int
  let width: Int?
  let height: Int?
  let sha256: String

  func toDictionary() -> [String: Any] {
    var payload: [String: Any] = [
      "uri": uri,
      "fileName": fileName,
      "mimeType": mimeType,
      "fileSize": fileSize,
      "sha256": sha256,
    ]
    if let width { payload["width"] = width }
    if let height { payload["height"] = height }
    return payload
  }
}

enum ComposerImageDropHelper {
  static let filePrefix = "cindy-composer-drop-"
  static let maxDropItems = 20
  static let maxDroppedImageBytes = 100 * 1024 * 1024

  private static let allowedFileExtensions: Set<String> = [
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff",
  ]

  private static let preferredImageTypes: [UTType] = [
    .png,
    .jpeg,
    .gif,
    .webP,
    .heic,
    .heif,
    .tiff,
    .bmp,
  ]

  private static let knownRasterTypeIdentifiers: Set<String> = [
    UTType.png.identifier,
    UTType.jpeg.identifier,
    UTType.gif.identifier,
    UTType.webP.identifier,
    UTType.heic.identifier,
    UTType.heif.identifier,
    UTType.tiff.identifier,
    UTType.bmp.identifier,
    UTType.rawImage.identifier,
    UTType.image.identifier,
    "public.heic",
    "public.heif",
    "org.webmproject.webp",
  ]

  private static let extensionByUTI: [String: String] = [
    UTType.png.identifier: "png",
    UTType.jpeg.identifier: "jpg",
    UTType.gif.identifier: "gif",
    UTType.webP.identifier: "webp",
    UTType.heic.identifier: "heic",
    UTType.heif.identifier: "heif",
    UTType.tiff.identifier: "tiff",
    UTType.bmp.identifier: "bmp",
  ]

  private static let mimeByExtension: [String: String] = [
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "heic": "image/heic",
    "heif": "image/heif",
    "tif": "image/tiff",
    "tiff": "image/tiff",
    "bmp": "image/bmp",
  ]

  static func isRasterImageType(_ type: UTType) -> Bool {
    if type == .svg || type.identifier == "public.svg-image" { return false }
    if knownRasterTypeIdentifiers.contains(type.identifier) { return true }
    return type.conforms(to: .image)
  }

  static func preferredImageTypeIdentifier(for provider: NSItemProvider) -> String? {
    for candidate in preferredImageTypes {
      if provider.hasItemConformingToTypeIdentifier(candidate.identifier) {
        return candidate.identifier
      }
    }
    var hasOnlySvg = false
    for identifier in provider.registeredTypeIdentifiers {
      guard let type = UTType(identifier) else { continue }
      if type == .svg {
        hasOnlySvg = true
        continue
      }
      if isRasterImageType(type) && type != .image {
        return identifier
      }
    }
    if !hasOnlySvg && provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
      return UTType.image.identifier
    }
    return nil
  }

  static func isImageFileURLProvider(_ provider: NSItemProvider) -> Bool {
    guard provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) else { return false }
    guard let suggested = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines),
          !suggested.isEmpty else {
      return false
    }
    let ext = URL(fileURLWithPath: suggested).pathExtension.lowercased()
    return allowedFileExtensions.contains(ext)
  }

  static func isImageProvider(_ provider: NSItemProvider) -> Bool {
    if preferredImageTypeIdentifier(for: provider) != nil { return true }
    return isImageFileURLProvider(provider)
  }

  static func containsImage(_ session: UIDropSession) -> Bool {
    session.items.contains { isImageProvider($0.itemProvider) }
  }

  static func imageProviders(in session: UIDropSession) -> [NSItemProvider] {
    session.items.map(\.itemProvider).filter(isImageProvider)
  }

  static func sanitizeFileName(suggestedName: String?, resolvedExtension: String, index: Int) -> String {
    let cleanExt = resolvedExtension
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .filter { $0.isLetter || $0.isNumber }
    let ext = cleanExt.isEmpty ? "jpg" : cleanExt
    let fallbackBase = "dropped-image-\(index + 1)"
    guard let raw = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return "\(fallbackBase).\(ext)"
    }
    let lastComponent = raw
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init) ?? ""
    if lastComponent.isEmpty || lastComponent == "." || lastComponent == ".." {
      return "\(fallbackBase).\(ext)"
    }
    let stem: String
    if let dot = lastComponent.lastIndex(of: "."), dot != lastComponent.startIndex {
      stem = String(lastComponent[..<dot])
    } else {
      stem = lastComponent
    }
    let filtered = stem.unicodeScalars.filter { scalar in
      scalar.value >= 0x20 && scalar != "/" && scalar != "\\" && scalar != ":"
    }
    let base = String(String.UnicodeScalarView(filtered)).trimmingCharacters(in: .whitespacesAndNewlines)
    let safeBase = (base.isEmpty || base == "." || base == "..") ? fallbackBase : base
    return "\(safeBase).\(ext)"
  }

  static func resolveExtension(urlExtension: String?, detectedUTI: String?, requestedTypeId: String?) -> String {
    if let detectedUTI {
      if let mapped = extensionByUTI[detectedUTI] { return mapped }
      if let type = UTType(detectedUTI), isRasterImageType(type),
         let preferred = type.preferredFilenameExtension, !preferred.isEmpty {
        return preferred.lowercased()
      }
    }
    if let urlExtension {
      let cleaned = urlExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if allowedFileExtensions.contains(cleaned) {
        return cleaned
      }
    }
    if let requestedTypeId {
      if let mapped = extensionByUTI[requestedTypeId] { return mapped }
      if let type = UTType(requestedTypeId), isRasterImageType(type),
         let preferred = type.preferredFilenameExtension, !preferred.isEmpty {
        return preferred.lowercased()
      }
    }
    return "jpg"
  }

  static func deduplicateLoadedImages(_ images: [LoadedDropImage]) -> (unique: [LoadedDropImage], droppedUris: [String], dedupedCount: Int) {
    var seenHashes = Set<String>()
    var unique: [LoadedDropImage] = []
    var droppedUris: [String] = []
    var dedupedCount = 0
    for image in images {
      if !image.sha256.isEmpty {
        if seenHashes.contains(image.sha256) {
          dedupedCount += 1
          droppedUris.append(image.uri)
          continue
        }
        seenHashes.insert(image.sha256)
      }
      unique.append(image)
    }
    return (unique, droppedUris, dedupedCount)
  }

  static func sha256Hex(of url: URL) -> String? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      let chunk = autoreleasepool {
        try? handle.read(upToCount: 64 * 1024)
      }
      guard let chunk, !chunk.isEmpty else { break }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  static func cacheDirectory() throws -> URL {
    let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("CindyDroppedImages", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private static var cleanedStaleCache = false
  private static let staleCacheLock = NSLock()

  static func cleanupStaleCacheOnce() {
    staleCacheLock.lock()
    if cleanedStaleCache {
      staleCacheLock.unlock()
      return
    }
    cleanedStaleCache = true
    staleCacheLock.unlock()
    DispatchQueue.global(qos: .utility).async {
      guard let dir = try? cacheDirectory(),
            let files = try? FileManager.default.contentsOfDirectory(
              at: dir,
              includingPropertiesForKeys: [.contentModificationDateKey],
              options: [.skipsHiddenFiles]
            ) else { return }
      let cutoff = Date().addingTimeInterval(-24 * 60 * 60)
      for file in files where file.lastPathComponent.hasPrefix(filePrefix) {
        let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if modified < cutoff {
          try? FileManager.default.removeItem(at: file)
        }
      }
    }
  }

  static func inspectAndFinalizeFile(
    at rawURL: URL,
    directory: URL,
    suggestedName: String?,
    requestedTypeId: String?,
    index: Int
  ) -> LoadedDropImage? {
    let size = (try? rawURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard size > 0, size <= maxDroppedImageBytes else {
      try? FileManager.default.removeItem(at: rawURL)
      return nil
    }
    guard let source = CGImageSourceCreateWithURL(rawURL as CFURL, nil),
          CGImageSourceGetCount(source) > 0 else {
      try? FileManager.default.removeItem(at: rawURL)
      return nil
    }
    let detectedUTI = CGImageSourceGetType(source) as String?
    if let detectedUTI, let detectedType = UTType(detectedUTI), !isRasterImageType(detectedType) {
      try? FileManager.default.removeItem(at: rawURL)
      return nil
    }
    let ext = resolveExtension(
      urlExtension: rawURL.pathExtension,
      detectedUTI: detectedUTI,
      requestedTypeId: requestedTypeId
    )
    var finalURL = rawURL
    if rawURL.pathExtension.lowercased() != ext {
      let renamed = directory
        .appendingPathComponent("\(filePrefix)\(UUID().uuidString)")
        .appendingPathExtension(ext)
      do {
        try FileManager.default.moveItem(at: rawURL, to: renamed)
        finalURL = renamed
      } catch {
        try? FileManager.default.removeItem(at: renamed)
      }
    }
    var pixelWidth: Int?
    var pixelHeight: Int?
    if let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
       let width = properties[kCGImagePropertyPixelWidth] as? Int,
       let height = properties[kCGImagePropertyPixelHeight] as? Int {
      let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
      let rotated = (5...8).contains(orientation)
      pixelWidth = rotated ? height : width
      pixelHeight = rotated ? width : height
    }
    guard let digest = sha256Hex(of: finalURL) else {
      try? FileManager.default.removeItem(at: finalURL)
      return nil
    }
    let resolvedType = UTType(filenameExtension: finalURL.pathExtension)
      ?? detectedUTI.flatMap { UTType($0) }
    let mimeType = resolvedType?.preferredMIMEType
      ?? mimeByExtension[finalURL.pathExtension.lowercased()]
      ?? "image/jpeg"
    let fileName = sanitizeFileName(
      suggestedName: suggestedName,
      resolvedExtension: finalURL.pathExtension,
      index: index
    )
    return LoadedDropImage(
      uri: finalURL.absoluteString,
      fileName: fileName,
      mimeType: mimeType,
      fileSize: size,
      width: pixelWidth,
      height: pixelHeight,
      sha256: digest
    )
  }

  static func writeImageData(
    _ data: Data,
    directory: URL,
    suggestedName: String?,
    requestedTypeId: String?,
    preferredExtension: String?,
    index: Int
  ) -> LoadedDropImage? {
    guard !data.isEmpty, data.count <= maxDroppedImageBytes else { return nil }
    let ext = resolveExtension(
      urlExtension: preferredExtension,
      detectedUTI: nil,
      requestedTypeId: requestedTypeId
    )
    let target = directory
      .appendingPathComponent("\(filePrefix)\(UUID().uuidString)")
      .appendingPathExtension(ext)
    do {
      try data.write(to: target, options: .atomic)
    } catch {
      try? FileManager.default.removeItem(at: target)
      return nil
    }
    return inspectAndFinalizeFile(
      at: target,
      directory: directory,
      suggestedName: suggestedName,
      requestedTypeId: requestedTypeId,
      index: index
    )
  }

  static func loadImageItem(
    from provider: NSItemProvider,
    index: Int,
    directory: URL,
    registerProgress: @escaping (Progress) -> Void,
    isCancelled: @escaping () -> Bool,
    completion: @escaping (LoadedDropImage?) -> Void
  ) {
    let settleLock = NSLock()
    var settled = false
    let finish: (LoadedDropImage?) -> Void = { loaded in
      settleLock.lock()
      if settled {
        settleLock.unlock()
        if let loaded, let url = URL(string: loaded.uri) {
          try? FileManager.default.removeItem(at: url)
        }
        return
      }
      settled = true
      settleLock.unlock()
      if isCancelled() {
        if let loaded, let url = URL(string: loaded.uri) {
          try? FileManager.default.removeItem(at: url)
        }
        completion(nil)
        return
      }
      completion(loaded)
    }

    let loadItemFallback: (String) -> Void = { typeId in
      guard !isCancelled() else {
        finish(nil)
        return
      }
      provider.loadItem(forTypeIdentifier: typeId, options: nil) { item, error in
        guard !isCancelled(), error == nil, let item else {
          finish(nil)
          return
        }
        DispatchQueue.global(qos: .userInitiated).async {
          guard !isCancelled() else { finish(nil); return }
          if let url = item as? URL {
            let ext = resolveExtension(
              urlExtension: url.pathExtension,
              detectedUTI: nil,
              requestedTypeId: typeId
            )
            let target = directory
              .appendingPathComponent("\(filePrefix)\(UUID().uuidString)")
              .appendingPathExtension(ext)
            do {
              try FileManager.default.copyItem(at: url, to: target)
              let loaded = inspectAndFinalizeFile(
                at: target,
                directory: directory,
                suggestedName: provider.suggestedName ?? url.lastPathComponent,
                requestedTypeId: typeId,
                index: index
              )
              finish(loaded)
              return
            } catch {
              try? FileManager.default.removeItem(at: target)
            }
          }
          if let data = item as? Data, !data.isEmpty {
            let loaded = writeImageData(
              data,
              directory: directory,
              suggestedName: provider.suggestedName,
              requestedTypeId: typeId,
              preferredExtension: UTType(typeId)?.preferredFilenameExtension,
              index: index
            )
            finish(loaded)
            return
          }
          if let image = item as? UIImage {
            let png = image.pngData()
            let data = png ?? image.jpegData(compressionQuality: 0.92)
            guard let data else { finish(nil); return }
            let loaded = writeImageData(
              data,
              directory: directory,
              suggestedName: provider.suggestedName,
              requestedTypeId: png != nil ? UTType.png.identifier : UTType.jpeg.identifier,
              preferredExtension: png != nil ? "png" : "jpg",
              index: index
            )
            finish(loaded)
            return
          }
          finish(nil)
        }
      }
    }

    if let typeId = preferredImageTypeIdentifier(for: provider) {
      let fileProgress = provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
        if !isCancelled(), error == nil, let url {
          let ext = resolveExtension(
            urlExtension: url.pathExtension,
            detectedUTI: nil,
            requestedTypeId: typeId
          )
          let target = directory
            .appendingPathComponent("\(filePrefix)\(UUID().uuidString)")
            .appendingPathExtension(ext)
          var copied = false
          do {
            try FileManager.default.copyItem(at: url, to: target)
            copied = true
          } catch {
            try? FileManager.default.removeItem(at: target)
          }
          if copied {
            let loaded = inspectAndFinalizeFile(
              at: target,
              directory: directory,
              suggestedName: provider.suggestedName,
              requestedTypeId: typeId,
              index: index
            )
            finish(loaded)
            return
          }
        }
        guard !isCancelled() else { finish(nil); return }
        DispatchQueue.global(qos: .userInitiated).async {
          guard !isCancelled() else { finish(nil); return }
          let dataProgress = provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, dataError in
            if !isCancelled(), dataError == nil, let data, !data.isEmpty {
              DispatchQueue.global(qos: .userInitiated).async {
                guard !isCancelled() else { finish(nil); return }
                let loaded = writeImageData(
                  data,
                  directory: directory,
                  suggestedName: provider.suggestedName,
                  requestedTypeId: typeId,
                  preferredExtension: UTType(typeId)?.preferredFilenameExtension,
                  index: index
                )
                finish(loaded)
              }
              return
            }
            DispatchQueue.global(qos: .userInitiated).async {
              loadItemFallback(typeId)
            }
          }
          registerProgress(dataProgress)
        }
      }
      registerProgress(fileProgress)
      return
    }

    if isImageFileURLProvider(provider) {
      let progress = provider.loadFileRepresentation(forTypeIdentifier: UTType.fileURL.identifier) { url, error in
        guard !isCancelled(), error == nil, let url else {
          finish(nil)
          return
        }
        let target = directory
          .appendingPathComponent("\(filePrefix)\(UUID().uuidString)")
          .appendingPathExtension(url.pathExtension.isEmpty ? "jpg" : url.pathExtension.lowercased())
        do {
          try FileManager.default.copyItem(at: url, to: target)
          let loaded = inspectAndFinalizeFile(
            at: target,
            directory: directory,
            suggestedName: provider.suggestedName ?? url.lastPathComponent,
            requestedTypeId: nil,
            index: index
          )
          finish(loaded)
        } catch {
          try? FileManager.default.removeItem(at: target)
          finish(nil)
        }
      }
      registerProgress(progress)
      return
    }

    finish(nil)
  }
}

final class ComposerImageTextDropBridge: NSObject, UITextDropDelegate {
  weak var dropZone: ComposerImageDropZoneView?

  init(dropZone: ComposerImageDropZoneView) {
    self.dropZone = dropZone
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    willBecomeEditableForDrop drop: UITextDropRequest
  ) -> UITextDropEditability {
    if let dropZone, dropZone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) {
      return .no
    }
    return .temporary
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    proposalForDrop drop: UITextDropRequest
  ) -> UITextDropProposal {
    if let dropZone, dropZone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) {
      dropZone.childDropDidEnter(for: textDroppableView)
      let proposal = UITextDropProposal(operation: .copy)
      proposal.dropPerformer = .delegate
      proposal.dropProgressMode = .custom
      return proposal
    }
    let operation: UIDropOperation = drop.dropSession.localDragSession != nil ? .move : .copy
    return UITextDropProposal(operation: operation)
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    dropSessionDidEnter session: UIDropSession
  ) {
    if let dropZone, dropZone.isDropEnabled, ComposerImageDropHelper.containsImage(session) {
      dropZone.childDropDidEnter(for: textDroppableView)
    }
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    dropSessionDidExit session: UIDropSession
  ) {
    dropZone?.childDropDidExit(for: textDroppableView)
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    dropSessionDidEnd session: UIDropSession
  ) {
    dropZone?.childDropDidExit(for: textDroppableView)
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    willPerformDrop drop: UITextDropRequest
  ) {
    guard let dropZone, dropZone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) else {
      return
    }
    dropZone.childDropDidExit(for: textDroppableView)
    dropZone.performImageDrop(drop.dropSession)
  }
}

final class ComposerImageDropZoneView: ExpoView, UIDropInteractionDelegate {
  let onDropActiveChange = EventDispatcher()
  let onDropStart = EventDispatcher()
  let onDropImages = EventDispatcher()

  private(set) var isDropEnabled = false
  var maxCount = ComposerImageDropHelper.maxDropItems

  private var dropInteraction: UIDropInteraction?
  private var textDropBridge: ComposerImageTextDropBridge?
  private let bridgedTextViews = NSHashTable<UITextView>.weakObjects()
  private var selfHovering = false
  private var hoveredChildren = Set<ObjectIdentifier>()
  private var lastEmittedHover = false
  private let loadsLock = NSLock()
  private var activeLoads: [UUID: [Progress]] = [:]
  private var cancelledLoadIDs = Set<UUID>()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    let interaction = UIDropInteraction(delegate: self)
    dropInteraction = interaction
    addInteraction(interaction)
    textDropBridge = ComposerImageTextDropBridge(dropZone: self)
    ComposerImageDropHelper.cleanupStaleCacheOnce()
  }

  deinit {
    cancelAllActiveLoads()
    detachTextDropBridge()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      resetHoverState()
      cancelAllActiveLoads()
      detachTextDropBridge()
    } else if isDropEnabled {
      scheduleBridgeAttachment()
    }
  }

  func setDropEnabled(_ enabled: Bool) {
    guard isDropEnabled != enabled else { return }
    isDropEnabled = enabled
    if !enabled {
      resetHoverState()
      detachTextDropBridge()
    } else if window != nil {
      scheduleBridgeAttachment()
    }
  }

  func childDropDidEnter(for view: UIView) {
    guard isDropEnabled else { return }
    hoveredChildren.insert(ObjectIdentifier(view))
    syncHoverState()
  }

  func childDropDidExit(for view: UIView) {
    hoveredChildren.remove(ObjectIdentifier(view))
    syncHoverState()
  }

  private func resetHoverState() {
    selfHovering = false
    hoveredChildren.removeAll()
    syncHoverState()
  }

  private func syncHoverState() {
    let active = isDropEnabled && (selfHovering || !hoveredChildren.isEmpty)
    guard active != lastEmittedHover else { return }
    lastEmittedHover = active
    onDropActiveChange(["active": active])
  }

  private func scheduleBridgeAttachment() {
    DispatchQueue.main.async { [weak self] in
      self?.attachTextDropBridgeIfNeeded()
    }
  }

  private func attachTextDropBridgeIfNeeded() {
    guard isDropEnabled, window != nil, let bridge = textDropBridge else { return }
    var stack: [UIView] = subviews
    while let view = stack.popLast() {
      if let textView = view as? UITextView {
        if !(textView is ComposerTextView), textView.textDropDelegate == nil {
          textView.textDropDelegate = bridge
          bridgedTextViews.add(textView)
        }
      }
      stack.append(contentsOf: view.subviews)
    }
  }

  private func detachTextDropBridge() {
    guard let bridge = textDropBridge else { return }
    for textView in bridgedTextViews.allObjects {
      if textView.textDropDelegate === bridge {
        textView.textDropDelegate = nil
      }
    }
    bridgedTextViews.removeAllObjects()
  }

  private func cancelAllActiveLoads() {
    loadsLock.lock()
    let pending = activeLoads
    activeLoads.removeAll()
    for id in pending.keys {
      cancelledLoadIDs.insert(id)
    }
    loadsLock.unlock()
    for progresses in pending.values {
      for progress in progresses {
        progress.cancel()
      }
    }
  }

  private func isLoadCancelled(_ loadID: UUID) -> Bool {
    loadsLock.lock()
    let cancelled = cancelledLoadIDs.contains(loadID)
    loadsLock.unlock()
    return cancelled
  }

  private func registerProgress(_ progress: Progress, for loadID: UUID) {
    loadsLock.lock()
    if cancelledLoadIDs.contains(loadID) {
      loadsLock.unlock()
      progress.cancel()
      return
    }
    activeLoads[loadID, default: []].append(progress)
    loadsLock.unlock()
  }

  private func clearLoad(_ loadID: UUID) {
    loadsLock.lock()
    activeLoads.removeValue(forKey: loadID)
    cancelledLoadIDs.remove(loadID)
    loadsLock.unlock()
  }

  func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
    guard isDropEnabled else { return false }
    attachTextDropBridgeIfNeeded()
    return ComposerImageDropHelper.containsImage(session)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: UIDropSession) {
    guard isDropEnabled, ComposerImageDropHelper.containsImage(session) else { return }
    selfHovering = true
    syncHoverState()
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
    guard isDropEnabled, ComposerImageDropHelper.containsImage(session) else {
      return UIDropProposal(operation: .cancel)
    }
    return UIDropProposal(operation: .copy)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) {
    selfHovering = false
    syncHoverState()
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) {
    resetHoverState()
  }

  func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
    resetHoverState()
    performImageDrop(session)
  }

  func performImageDrop(_ session: UIDropSession) {
    resetHoverState()
    guard isDropEnabled else { return }
    let providers = ComposerImageDropHelper.imageProviders(in: session)
    let totalCount = providers.count
    guard totalCount > 0 else { return }
    let limit = max(0, min(maxCount, ComposerImageDropHelper.maxDropItems))
    guard limit > 0 else {
      onDropImages([
        "items": [],
        "totalCount": totalCount,
        "failedCount": 0,
        "truncatedCount": totalCount,
        "dedupedCount": 0,
      ])
      return
    }
    let directory: URL
    do {
      directory = try ComposerImageDropHelper.cacheDirectory()
    } catch {
      onDropImages([
        "items": [],
        "totalCount": totalCount,
        "failedCount": totalCount,
        "truncatedCount": 0,
        "dedupedCount": 0,
      ])
      return
    }
    let slice = Array(providers.prefix(limit))
    let truncatedCount = totalCount - slice.count
    onDropStart(["count": slice.count])

    let loadID = UUID()
    loadsLock.lock()
    activeLoads[loadID] = []
    loadsLock.unlock()

    let group = DispatchGroup()
    let resultsLock = NSLock()
    var results = Array<LoadedDropImage?>(repeating: nil, count: slice.count)

    for (index, provider) in slice.enumerated() {
      group.enter()
      ComposerImageDropHelper.loadImageItem(
        from: provider,
        index: index,
        directory: directory,
        registerProgress: { [weak self] progress in
          self?.registerProgress(progress, for: loadID)
        },
        isCancelled: { [weak self] in
          guard let self else { return true }
          return self.isLoadCancelled(loadID)
        },
        completion: { loaded in
          resultsLock.lock()
          results[index] = loaded
          resultsLock.unlock()
          group.leave()
        }
      )
    }

    group.notify(queue: .main) { [weak self] in
      guard let self else {
        for item in results.compactMap({ $0 }) {
          if let url = URL(string: item.uri) {
            try? FileManager.default.removeItem(at: url)
          }
        }
        return
      }
      let cancelled = self.isLoadCancelled(loadID) || self.window == nil
      self.clearLoad(loadID)
      let loadedItems = results.compactMap { $0 }
      if cancelled {
        for item in loadedItems {
          if let url = URL(string: item.uri) {
            try? FileManager.default.removeItem(at: url)
          }
        }
        return
      }
      let failedCount = slice.count - loadedItems.count
      let dedup = ComposerImageDropHelper.deduplicateLoadedImages(loadedItems)
      for uri in dedup.droppedUris {
        if let url = URL(string: uri) {
          try? FileManager.default.removeItem(at: url)
        }
      }
      self.onDropImages([
        "items": dedup.unique.map { $0.toDictionary() },
        "totalCount": totalCount,
        "failedCount": failedCount,
        "truncatedCount": truncatedCount,
        "dedupedCount": dedup.dedupedCount,
      ])
    }
  }
}

extension UIView {
  func enclosingComposerImageDropZone() -> ComposerImageDropZoneView? {
    var cursor = superview
    while let view = cursor {
      if let zone = view as? ComposerImageDropZoneView {
        return zone
      }
      cursor = view.superview
    }
    return nil
  }
}
