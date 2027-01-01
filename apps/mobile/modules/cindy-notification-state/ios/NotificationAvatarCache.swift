import Foundation
import ImageIO
import UniformTypeIdentifiers

final class NotificationAvatarCache {
  static let shared: NotificationAvatarCache? = {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String,
          let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group),
          let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
    return NotificationAvatarCache(root: container.appendingPathComponent("Library/Caches/notification-avatars-v1"),
                                   media: cache.appendingPathComponent("remote-media"))
  }()

  let root: URL
  let media: URL
  private let files = FileManager.default
  private var authorizedOwner: String?

  init(root: URL, media: URL) {
    self.root = root
    self.media = media
  }

  private var marker: URL { root.appendingPathComponent("owner") }
  private var active: String? {
    guard let data = try? Data(contentsOf: marker), let owner = String(data: data, encoding: .utf8),
          Self.isHex(owner, length: 64) else { return nil }
    return owner
  }

  private static func isHex(_ value: String, length: Int) -> Bool {
    value.utf8.count == length && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  func activate(_ owner: String) {
    authorizedOwner = Self.isHex(owner, length: 64) ? owner : nil
    if authorizedOwner != nil && active == owner { return }
    try? files.removeItem(at: marker)
    if files.fileExists(atPath: root.path) {
      do { try files.removeItem(at: root) } catch { return }
    }
    guard Self.isHex(owner, length: 64) else { return }
    do {
      try files.createDirectory(at: root, withIntermediateDirectories: true)
      try Data(owner.utf8).write(to: marker, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch { return }
  }

  func imageData(for key: String) -> Data? {
    guard Self.isHex(key, length: 32), let owner = active else { return nil }
    let file = root.appendingPathComponent(key + ".jpg")
    guard let data = Self.read(file, limit: 32 * 1024),
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          CGImageSourceGetType(source) == UTType.jpeg.identifier as CFString,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          properties[kCGImagePropertyPixelWidth] as? Int == 128,
          properties[kCGImagePropertyPixelHeight] as? Int == 128,
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete, active == owner else { return nil }
    return data
  }

  func store(owner: String, key: String, uri: String) {
    guard authorizedOwner == owner, Self.isHex(key, length: 32),
          let file = URL(string: uri), file.isFileURL, file.host?.isEmpty != false,
          file.resolvingSymlinksInPath().deletingLastPathComponent().path ==
            media.appendingPathComponent("files-" + owner).resolvingSymlinksInPath().path else { return }
    if active == nil { activate(owner) }
    guard active == owner else { return }
    let target = root.appendingPathComponent(key + ".jpg")
    if imageData(for: key) != nil {
      try? files.setAttributes([.modificationDate: Date()], ofItemAtPath: target.path)
      return
    }
    guard let data = Self.read(file, limit: 5 * 1024 * 1024),
          let jpeg = Self.thumbnail(data), jpeg.count <= 32 * 1024, active == owner else { return }
    do {
      let list = try files.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])
        .filter { $0.pathExtension == "jpg" && $0 != target }
      if list.count >= 128 {
        let dated = try list.map { ($0, try $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate ?? .distantPast) }
        for (url, _) in dated.sorted(by: { $0.1 < $1.1 }).prefix(list.count - 127) {
          try files.removeItem(at: url)
        }
      }
      try jpeg.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch { return }
  }

  private static func read(_ url: URL, limit: Int) -> Data? {
    guard let info = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
          info.isRegularFile == true, info.isSymbolicLink != true,
          let size = info.fileSize, (1...limit).contains(size),
          let data = try? Data(contentsOf: url), data.count == size else { return nil }
    return data
  }

  private static func thumbnail(_ data: Data) -> Data? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = props[kCGImagePropertyPixelWidth] as? Int, width > 0,
          let height = props[kCGImagePropertyPixelHeight] as? Int, height > 0, width <= 16_777_216 / height,
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 256,
          ] as CFDictionary),
          let context = CGContext(data: nil, width: 128, height: 128, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    context.setFillColor(gray: 229.0 / 255, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 128, height: 128))
    context.interpolationQuality = .high
    let scale = 128 / CGFloat(min(image.width, image.height))
    let w = CGFloat(image.width) * scale, h = CGFloat(image.height) * scale
    context.draw(image, in: CGRect(x: (128 - w) / 2, y: (128 - h) / 2, width: w, height: h))
    let output = NSMutableData()
    guard let rendered = context.makeImage(),
          let dest = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, rendered, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
    return CGImageDestinationFinalize(dest) ? output as Data : nil
  }
}
