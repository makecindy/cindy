import ExpoModulesCore
import Foundation

public final class CindyHistoryStorageModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyHistoryStorage")

    AsyncFunction("excludeFromBackup") { (uriString: String) -> Bool in
      guard let (documentsRoot, targetURL) = Self.resolveDocumentChildURL(uriString) else {
        return false
      }
      try FileManager.default.createDirectory(at: targetURL, withIntermediateDirectories: true)
      let canonicalRoot = documentsRoot.standardizedFileURL.resolvingSymlinksInPath().path
      let rootPrefix = canonicalRoot.hasSuffix("/") ? canonicalRoot : canonicalRoot + "/"
      let canonicalTarget = targetURL.standardizedFileURL.resolvingSymlinksInPath().path
      guard canonicalTarget.hasPrefix(rootPrefix), canonicalTarget.count > rootPrefix.count else {
        return false
      }
      var target = targetURL
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try target.setResourceValues(values)
      return true
    }
  }

  private static func resolveDocumentChildURL(_ uriString: String) -> (URL, URL)? {
    let rawURL: URL
    if uriString.hasPrefix("file://"), let parsed = URL(string: uriString) {
      rawURL = parsed
    } else if !uriString.isEmpty {
      rawURL = URL(fileURLWithPath: uriString, isDirectory: true)
    } else {
      return nil
    }
    guard rawURL.isFileURL else { return nil }
    guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
      return nil
    }
    let canonicalRootURL = documents.standardizedFileURL.resolvingSymlinksInPath()
    let rootPrefix = canonicalRootURL.path.hasSuffix("/") ? canonicalRootURL.path : canonicalRootURL.path + "/"

    let standardized = rawURL.standardizedFileURL
    let leaf = standardized.lastPathComponent
    guard !leaf.isEmpty, leaf != ".", leaf != ".." else { return nil }
    let resolvedParent = standardized.deletingLastPathComponent().resolvingSymlinksInPath()
    let candidateURL = resolvedParent.appendingPathComponent(leaf, isDirectory: true).standardizedFileURL
    guard candidateURL.path.hasPrefix(rootPrefix), candidateURL.path.count > rootPrefix.count else {
      return nil
    }
    return (canonicalRootURL, candidateURL)
  }
}
