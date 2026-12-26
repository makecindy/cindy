import Foundation
import ImageIO

@main
enum NotificationAvatarCacheTests {
  static func main() throws {
    let files = FileManager.default
    let base = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let cache = NotificationAvatarCache(root: base.appendingPathComponent("shared"), media: base.appendingPathComponent("media"))
    defer { try? files.removeItem(at: base) }
    let owner = String(repeating: "a", count: 64), other = String(repeating: "b", count: 64)
    let key = String(repeating: "c", count: 32), next = String(repeating: "d", count: 32)
    let folder = cache.media.appendingPathComponent("files-" + owner)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    let image = folder.appendingPathComponent("portrait.png")
    let source = URL(fileURLWithPath: CommandLine.arguments[1])
    try files.copyItem(at: source, to: image)
    cache.activate(owner)
    cache.store(owner: owner, key: key, uri: source.absoluteString)
    precondition(cache.imageData(for: key) == nil)
    cache.store(owner: other, key: key, uri: image.absoluteString)
    precondition(cache.imageData(for: key) == nil)
    cache.store(owner: owner, key: key, uri: image.absoluteString)
    let hit = cache.imageData(for: key)!
    precondition(hit.count <= 32 * 1024)
    try files.removeItem(at: cache.root)
    cache.store(owner: other, key: key, uri: image.absoluteString)
    precondition(cache.imageData(for: key) == nil)
    cache.store(owner: owner, key: key, uri: image.absoluteString)
    precondition(cache.imageData(for: key) == hit)
    let decoded = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithData(hit as CFData, nil)!, 0, nil)!
    precondition(decoded.width == 128 && decoded.height == 128)
    precondition(cache.imageData(for: next) == nil && cache.imageData(for: "../" + key) == nil)
    cache.activate(owner)
    precondition(cache.imageData(for: key) == hit)
    try Data("broken".utf8).write(to: cache.root.appendingPathComponent(key + ".jpg"))
    precondition(cache.imageData(for: key) == nil)
    cache.store(owner: owner, key: key, uri: image.absoluteString)
    precondition(cache.imageData(for: key) == hit)
    for i in 0...128 {
      cache.store(owner: owner, key: String(format: "%032x", i), uri: image.absoluteString)
    }
    let entries = try files.contentsOfDirectory(atPath: cache.root.path).filter { $0.hasSuffix(".jpg") }
    precondition(entries.count == 128 && cache.imageData(for: key) == nil)
    cache.activate(other)
    precondition(cache.imageData(for: String(format: "%032x", 128)) == nil)
    cache.store(owner: owner, key: key, uri: image.absoluteString)
    precondition(cache.imageData(for: key) == nil)
    cache.activate("")
    cache.store(owner: other, key: key, uri: image.absoluteString)
    cache.store(owner: owner, key: key, uri: image.absoluteString)
    precondition(!files.fileExists(atPath: cache.root.path))
    print("PASS notification avatar cache: 128x128, \(hit.count) bytes, bounded to 128 images, isolated on switch/logout")
  }
}
