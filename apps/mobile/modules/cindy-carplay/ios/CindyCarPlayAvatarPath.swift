import Foundation

/// Validates local `file://` avatar paths before CarPlay decodes them. Only files inside the
/// app bundle or app caches directory within a strict byte ceiling are accepted; network URLs,
/// symlinks escaping those roots, and traversal paths are rejected.
enum CindyCarPlayAvatarPath {
  static let maxFileBytes = 5 * 1024 * 1024

  static func defaultAllowedRoots() -> [URL] {
    var roots: [URL] = [Bundle.main.bundleURL.standardizedFileURL.resolvingSymlinksInPath()]
    if let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first {
      roots.append(caches.standardizedFileURL.resolvingSymlinksInPath())
    }
    return roots
  }

  static func validatedLocalFileURL(
    for uri: String?,
    allowedRoots: [URL] = defaultAllowedRoots(),
    fileManager: FileManager = .default
  ) -> URL? {
    guard let raw = uri?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
      let url = URL(string: raw), url.isFileURL,
      (url.host == nil || url.host?.isEmpty == true || url.host == "localhost") else {
      return nil
    }
    let resolved = url.standardizedFileURL.resolvingSymlinksInPath()
    let path = resolved.path
    let permitted = allowedRoots.contains { root in
      let rootPath = root.standardizedFileURL.resolvingSymlinksInPath().path
      let prefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
      return path.hasPrefix(prefix)
    }
    guard permitted else { return nil }
    var isDirectory: ObjCBool = false
    guard fileManager.fileExists(atPath: path, isDirectory: &isDirectory), !isDirectory.boolValue else {
      return nil
    }
    guard let attrs = try? fileManager.attributesOfItem(atPath: path),
      let size = attrs[.size] as? NSNumber,
      size.intValue > 0,
      size.intValue <= maxFileBytes else {
      return nil
    }
    return resolved
  }
}
