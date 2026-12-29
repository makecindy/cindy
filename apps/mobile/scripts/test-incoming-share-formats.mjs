import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'darwin') {
  console.error('[share-formats] SKIP: Apple frameworks unavailable');
  process.exit(77);
}
const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../plugins/incoming-share-formats.swift'), 'utf8');
const harness = `
import Foundation
import UniformTypeIdentifiers
import ImageIO
let testRoot = URL(fileURLWithPath: CommandLine.arguments[1])
let NSExtensionJavaScriptPreprocessingResultsKey = "NSExtensionJavaScriptPreprocessingResultsKey"
class UIImage: NSObject { func pngData() -> Data? { nil } }
final class EphemeralProvider: NSItemProvider {
  var url: URL!
  var encodedURL = false
  var barePathString = false
  override func loadItem(forTypeIdentifier identifier: String, options: [AnyHashable: Any]? = nil, completionHandler: NSItemProvider.CompletionHandler? = nil) {
    Thread.current.threadDictionary["owning-provider-callback"] = true
    let value: NSSecureCoding = barePathString ? (url.path as NSString)
      : encodedURL ? NSData(data: Data(url.absoluteString.utf8)) : url as NSURL
    completionHandler?(value, nil)
    Thread.current.threadDictionary.removeObject(forKey: "owning-provider-callback")
    try? FileManager.default.removeItem(at: url)
  }
}
final class UnreadableFileURLProvider: NSItemProvider {
  var unreadableURL: URL!
  var fallbackURL: URL!
  override func loadItem(forTypeIdentifier identifier: String, options: [AnyHashable: Any]? = nil, completionHandler: NSItemProvider.CompletionHandler? = nil) {
    Thread.current.threadDictionary["owning-provider-callback"] = true
    completionHandler?(unreadableURL as NSURL, nil)
    Thread.current.threadDictionary.removeObject(forKey: "owning-provider-callback")
  }
  override func loadFileRepresentation(forTypeIdentifier identifier: String, completionHandler: @escaping (URL?, Error?) -> Void) -> Progress {
    Thread.current.threadDictionary["owning-provider-callback"] = true
    completionHandler(fallbackURL, nil)
    Thread.current.threadDictionary.removeObject(forKey: "owning-provider-callback")
    return Progress(totalUnitCount: 0)
  }
}
// A modern provider can vend bytes without implementing legacy loadItem
// or supplying a temporary file for loadFileRepresentation.
final class BytesProvider: NSItemProvider {
  var legacyItem: NSSecureCoding?
  override func loadItem(forTypeIdentifier identifier: String, options: [AnyHashable: Any]? = nil, completionHandler: NSItemProvider.CompletionHandler? = nil) {
    completionHandler?(legacyItem, legacyItem == nil ? CocoaError(.fileReadUnsupportedScheme) : nil)
  }
  override func loadFileRepresentation(forTypeIdentifier identifier: String, completionHandler: @escaping (URL?, Error?) -> Void) -> Progress {
    completionHandler(nil, CocoaError(.fileReadUnsupportedScheme))
    return Progress(totalUnitCount: 0)
  }
}
enum ShareType { case text, url, image, video, audio, file }
struct SharePayload { let type: ShareType; let value: String; let mimeType: String?; let metadata: String? }
final class Adapter {
  var requireProviderCallback = false
  func parse(_ provider: NSItemProvider) async -> SharePayload? { await parseProvider(provider) }
  func isAuxiliaryUnsupported(_ provider: NSItemProvider) -> Bool { isAuxiliaryUnsupportedProvider(provider) }
  func copyRegular(from url: URL, to dest: URL) throws -> Bool { try Self.copyRegularFile(from: url, to: dest) }
  func streamCopy(from src: URL, to dest: URL) throws { try Self.streamCopyFile(from: src, to: dest) }
  func copyAndProcessFile(url: URL, type: ShareType) -> SharePayload? {
    precondition(!requireProviderCallback || Thread.current.threadDictionary["owning-provider-callback"] as? Bool == true, "URL escaped provider callback")
    guard url.isFileURL, let bytes = try? Data(contentsOf: url) else { return nil }
    return saveDataToAppGroup(data: bytes, fileName: url.lastPathComponent, type: type, mimeType: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType)
  }
  func saveDataToAppGroup(data: Data, fileName: String, type: ShareType, mimeType: String?) -> SharePayload? {
    let folder = testRoot.appendingPathComponent(UUID().uuidString)
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appendingPathComponent(fileName)
    try! data.write(to: url)
    return SharePayload(type: type, value: url.absoluteString, mimeType: mimeType, metadata: nil)
  }
  ${source}
}
@main struct FormatTests {
  static func main() async {
    let root = testRoot.appendingPathComponent(UUID().uuidString)
    try! FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let adapter = Adapter()
    let selected = CommandLine.arguments[2]
    // The file URL owns the bytes; a separate image representation may be only
    // its thumbnail. Extensionless originals must not inherit that preview type.
    let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")!
    for (type, bytes, expected) in [(UTType.utf8PlainText, Data("备忘录文字".utf8), ShareType.text),
                                    (.png, png, .image), (.pdf, Data("%PDF-test".utf8), .file)] {
      let provider = BytesProvider()
      provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
        done(bytes, nil); return nil
      }
      guard let payload = await adapter.parse(provider), payload.type == expected else {
        fatalError("Missing data representation for " + type.identifier)
      }
      if expected == .text {
        precondition(payload.value == "备忘录文字")
      } else {
        let file = URL(string: payload.value)!
        precondition(try! Data(contentsOf: file) == bytes)
      }
    }
    let article = URL(string: "https://mp.weixin.qq.com/s/example")!
    let unusableItems: [NSSecureCoding?] = [nil, "" as NSString, URL(string: "relative/article")! as NSURL,
                                           URL(fileURLWithPath: "/tmp/preview") as NSURL]
    for item in unusableItems {
      let articleProvider = BytesProvider()
      articleProvider.legacyItem = item
      articleProvider.registerDataRepresentation(forTypeIdentifier: UTType.url.identifier, visibility: .all) { done in
        done(article.dataRepresentation, nil); return nil
      }
      let received = await adapter.parse(articleProvider)
      precondition(received?.type == .url && received?.value == article.absoluteString)
    }
    print("PASS: article URL bytes survive unavailable, empty, relative and file URL items")
    print("PASS: text, photos and documents available only as data representations")
    // Byte-only providers bypass loadItem. Native UTF-16 accepts a BOM, while
    // the external representation defaults to big-endian without one.
    for (type, bytes) in [(UTType.utf16PlainText, Data([0x41, 0, 0x42, 0])),
                         (.utf16PlainText, Data([0xff, 0xfe, 0x41, 0, 0x42, 0])),
                         (.utf16ExternalPlainText, Data([0, 0x41, 0, 0x42]))] {
      let provider = BytesProvider()
      provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
        done(bytes, nil); return nil
      }
      guard let payload = await adapter.parse(provider), payload.type == .text, payload.value == "AB" else {
        fatalError("Incorrect byte order or BOM handling for " + type.identifier)
      }
    }
    // The generic file pass also sees audio and movie types. It must not ask
    // for their bytes after the file representation fails.
    for type in [UTType.mpeg4Movie, .mp3] {
      let provider = BytesProvider()
      provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { _ in
        fatalError("Requested in-memory media bytes for " + type.identifier)
      }
      let payload = await adapter.parse(provider)
      precondition(payload == nil, "Missing file should leave the media share unhandled")
    }
    if selected != "raw-image" {
      let url = root.appendingPathComponent("data encoded document.pdf")
      let bytes = Data("original file URL document".utf8)
      try! bytes.write(to: url)
      let provider = NSItemProvider()
      provider.registerDataRepresentation(forTypeIdentifier: UTType.fileURL.identifier, visibility: .all) { done in
        done(Data(url.absoluteString.utf8), nil); return nil
      }
      guard let payload = await adapter.parse(provider), payload.type == .file,
            let result = URL(string: payload.value) else { fatalError("Missing Data-encoded file URL") }
      precondition(result.lastPathComponent == url.lastPathComponent && (try! Data(contentsOf: result)) == bytes)
      let ephemeral = EphemeralProvider()
      ephemeral.url = url; ephemeral.encodedURL = true
      ephemeral.registerItem(forTypeIdentifier: UTType.fileURL.identifier, loadHandler: { _, _, _ in })
      adapter.requireProviderCallback = true
      guard let copied = await adapter.parse(ephemeral), let copy = URL(string: copied.value) else { fatalError("Missing temporary Data-encoded file URL") }
      precondition(try! Data(contentsOf: copy) == bytes)
      precondition(!FileManager.default.fileExists(atPath: url.path))
      adapter.requireProviderCallback = false
      print("PASS: Data-encoded file URLs preserve originals within provider callbacks")
    }
    if selected != "data-file-url" {
      let gif = Data(base64Encoded: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")!
      for (bytes, type, provider) in [(png, UTType.png, NSItemProvider()), (gif, UTType.gif, BytesProvider())] {
        provider.registerDataRepresentation(forTypeIdentifier: UTType.image.identifier, visibility: .all) { done in
          done(bytes, nil); return nil
        }
        precondition(provider.suggestedName == nil)
        guard let payload = await adapter.parse(provider), payload.type == .image,
              let result = URL(string: payload.value) else { fatalError("Missing abstract image data") }
        precondition(result.pathExtension == type.preferredFilenameExtension && payload.mimeType == type.preferredMIMEType,
                     "Abstract image bytes lost their concrete format")
        precondition(try! Data(contentsOf: result) == bytes)
      }
      print("PASS: unnamed abstract image bytes preserve concrete extensions and MIME")
      // An abstract image provider can return an object archive when asked for
      // bytes. A keyed archive must not be delivered as an image attachment.
      let archive = try! NSKeyedArchiver.archivedData(withRootObject: png as NSData, requiringSecureCoding: true)
      let archiveProvider = BytesProvider()
      archiveProvider.registerDataRepresentation(forTypeIdentifier: UTType.image.identifier, visibility: .all) { done in
        done(archive, nil); return nil
      }
      let payload = await adapter.parse(archiveProvider)
      precondition(payload == nil, "Object archive was accepted as an image")
    }
    for (name, bytes, kind) in [("extensionless-document", Data("original document bytes".utf8), ShareType.file),
                                ("extensionless-image", png, ShareType.image)] {
      let url = root.appendingPathComponent(name)
      try! bytes.write(to: url)
      let provider = EphemeralProvider()
      provider.url = url
      provider.registerItem(forTypeIdentifier: UTType.fileURL.identifier, loadHandler: { _, _, _ in })
      provider.registerDataRepresentation(forTypeIdentifier: UTType.image.identifier, visibility: .all) { done in
        done(png, nil); return nil
      }
      adapter.requireProviderCallback = true
      guard let payload = await adapter.parse(provider), payload.type == kind,
            let result = URL(string: payload.value) else { fatalError("Thumbnail retyped extensionless original: " + name) }
      precondition(result.lastPathComponent == name && (try! Data(contentsOf: result)) == bytes)
      precondition(!FileManager.default.fileExists(atPath: url.path))
      adapter.requireProviderCallback = false
    }
    print("PASS: extensionless file URLs use their original content, not thumbnails")
    for ext in ["md", "swift"] {
      let type = UTType(filenameExtension: ext)!
      precondition(type.conforms(to: .plainText))
      let url = root.appendingPathComponent("original." + ext)
      let bytes = Data("original file bytes".utf8)
      try! bytes.write(to: url)
      let provider = NSItemProvider()
      provider.suggestedName = url.lastPathComponent
      provider.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { completion in
        completion(url, false, nil); return nil
      }
      provider.registerDataRepresentation(forTypeIdentifier: UTType.plainText.identifier, visibility: .all) { completion in
        completion(Data("preview only".utf8), nil); return nil
      }
      precondition(!provider.registeredTypeIdentifiers.contains(UTType.fileURL.identifier))
      guard let payload = await adapter.parse(provider), payload.type == .file,
            let result = URL(string: payload.value) else { fatalError("Concrete text became preview: " + ext) }
      precondition(result.lastPathComponent == url.lastPathComponent)
      precondition(payload.mimeType == type.preferredMIMEType)
      precondition(try! Data(contentsOf: result) == bytes)
      try! FileManager.default.removeItem(at: result.deletingLastPathComponent())
    }
    for type in [UTType.plainText, .utf8PlainText, .utf16PlainText, .utf16ExternalPlainText] {
      let provider = NSItemProvider()
      provider.registerItem(forTypeIdentifier: type.identifier, loadHandler: { completion, _, _ in
        completion?("shared passage" as NSString, nil)
      })
      guard let payload = await adapter.parse(provider) else { fatalError("Missing text preview") }
      precondition(payload.type == .text && payload.value == "shared passage")
    }
    // A concrete property list is a document, not Safari's preprocessing envelope.
    for type in [UTType.propertyList, .xmlPropertyList, .binaryPropertyList] {
      let bytes = try! PropertyListSerialization.data(fromPropertyList: ["original": "document"], format: type == .binaryPropertyList ? .binary : .xml, options: 0)
      for preview in [UTType.image, .url, .plainText] {
        let provider = NSItemProvider()
        provider.suggestedName = "original.plist"
        provider.registerItem(forTypeIdentifier: preview.identifier, loadHandler: { done, _, _ in
          done?(preview == .url ? NSURL(string: "https://example.com/preview")! : NSData(data: Data("preview only".utf8)), nil)
        })
        provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in done(bytes, nil); return nil }
        guard let payload = await adapter.parse(provider), payload.type == .file,
              let url = URL(string: payload.value) else { fatalError("Preview replaced concrete property list: " + type.identifier + "/" + preview.identifier) }
        precondition(url.lastPathComponent == "original.plist" && payload.mimeType == type.preferredMIMEType)
        precondition(try! Data(contentsOf: url) == bytes)
      }
    }
    let safari = NSItemProvider()
    safari.registerItem(forTypeIdentifier: UTType.propertyList.identifier, loadHandler: { done, _, _ in
      done?([NSExtensionJavaScriptPreprocessingResultsKey: ["title": "Page title", "url": "https://example.com/page", "selection": "Selected text"]] as NSDictionary, nil)
    })
    guard let page = await adapter.parse(safari) else { fatalError("Missing Safari page") }
    precondition(page.type == .text && page.value == "Page title\\n\\nhttps://example.com/page\\n\\nSelected text")
    print("PASS: concrete property lists beat previews; Safari preprocessing remains text")
    // A concrete image export is the primary content even with a source URL.
    for type in [UTType.png, .jpeg, .heic] {
      let provider = NSItemProvider()
      let name = "original." + type.preferredFilenameExtension!
      let bytes = Data("original image export".utf8)
      provider.suggestedName = name
      provider.registerItem(forTypeIdentifier: UTType.url.identifier, loadHandler: { done, _, _ in
        done?(NSURL(string: "https://example.com/image-source")!, nil)
      })
      provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in done(bytes, nil); return nil }
      guard let payload = await adapter.parse(provider), payload.type == .image,
            let result = URL(string: payload.value) else { fatalError("Source URL replaced concrete image: " + type.identifier) }
      precondition(result.lastPathComponent == name && payload.mimeType == type.preferredMIMEType)
      precondition(try! Data(contentsOf: result) == bytes)
    }
    print("PASS: concrete images beat source URLs; abstract thumbnails remain previews")
    let link = NSItemProvider()
    let sharedURL = URL(string: "https://example.com/shared-page?source=provider")!
    link.registerDataRepresentation(forTypeIdentifier: UTType.image.identifier, visibility: .all) { done in
      done(Data("link thumbnail".utf8), nil); return nil
    }
    link.registerItem(forTypeIdentifier: UTType.url.identifier, loadHandler: { completion, _, _ in
      completion?(sharedURL as NSURL, nil)
    })
    guard let linked = await adapter.parse(link) else { fatalError("Missing web URL") }
    precondition(linked.type == .url && linked.value == sharedURL.absoluteString && linked.mimeType == "text/uri-list", "Thumbnail replaced web URL")
    print("PASS: web URL survives its image thumbnail")
    if selected != "file-url" {
      for type in [UTType.pdf, .mpeg4Movie] {
        let provider = NSItemProvider()
        let name = "original." + type.preferredFilenameExtension!
        let bytes = Data("original document or movie".utf8)
        provider.suggestedName = name
        // Advertise the thumbnail first, as real source apps may do.
        provider.registerDataRepresentation(forTypeIdentifier: UTType.image.identifier, visibility: .all) { done in
          done(Data("thumbnail".utf8), nil); return nil
        }
        provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { done in
          done(bytes, nil); return nil
        }
        provider.registerItem(forTypeIdentifier: UTType.url.identifier, loadHandler: { completion, _, _ in
          completion?(sharedURL as NSURL, nil)
        })
        guard let payload = await adapter.parse(provider),
              payload.type == (type.conforms(to: .movie) ? .video : .file),
              let url = URL(string: payload.value) else { fatalError("Thumbnail replaced original export") }
        precondition(url.lastPathComponent == name && payload.mimeType == type.preferredMIMEType)
        precondition(try! Data(contentsOf: url) == bytes)
      }
      let image = NSItemProvider()
      image.suggestedName = "original.png"
      image.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { done in
        done(Data("image bytes".utf8), nil); return nil
      }
      guard let payload = await adapter.parse(image) else { fatalError("Missing image") }
      precondition(payload.type == .image && payload.mimeType == UTType.png.preferredMIMEType)
      print("PASS: original documents/videos beat thumbnails; real images remain images")
    }
    if selected != "thumbnails" {
      let url = root.appendingPathComponent("ephemeral.pdf")
      let bytes = Data("ephemeral bytes".utf8)
      try! bytes.write(to: url)
      let provider = EphemeralProvider()
      provider.url = url
      provider.registerItem(forTypeIdentifier: UTType.fileURL.identifier, loadHandler: { _, _, _ in })
      adapter.requireProviderCallback = true
      guard let payload = await adapter.parse(provider), let result = URL(string: payload.value) else { fatalError("Missing ephemeral file") }
      precondition(try! Data(contentsOf: result) == bytes)
      precondition(!FileManager.default.fileExists(atPath: url.path))
      print("PASS: temporary file URL copied inside provider callback")
    }
    // Unreadable loadItem(public.file-url) must fall back to loadFileRepresentation(public.file-url)
    // and classify the recovered file accurately (.image vs .file).
    // 测试价值
    // - 生产入口与可观察结果：parseProvider -> loadFileRepresentation(public.file-url)
    //   -> fileShareType(恢复副本)；分享最终按 .image 走图片转换，或按 .file 原样保存。
    // - Bug／规则依据：#10997 的评审意见「恢复的图片跳过转换」；#13935 吸收修复后，
    //   fileShareType 仍必须按恢复副本自身分类，不能用不可读源 URL 的类型。
    // - 现有覆盖缺口：#13935 的矩阵只有一个 PNG；HEIC/TIFF/BMP 与无扩展名原图都没覆盖，
    //   而它们的类型只能由恢复副本的文件名／图片头得出。
    // - 最小失败输入：恢复副本 photo.heic；若 fileShareType 只认 PNG（漏掉 HEIC/TIFF/BMP
    //   与无扩展名原图），该行 fatalError；已用该变异做过先红后绿验证。
    // - tier：integration（真实 NSItemProvider + swiftc 编译生产 Swift）；复用现有表驱动
    //   矩阵，不新增文件。
    // - 实测耗时：node scripts/test-incoming-share-formats.mjs 约 4.8s（含两次 swiftc 编译）。
    do {
      for (name, bytes, expectedKind) in [("wechat.pdf", Data("%PDF-wechat".utf8), ShareType.file),
                                          ("wechat.png", png, ShareType.image),
                                          ("photo.heic", png, ShareType.image),
                                          ("scan.tiff", png, ShareType.image),
                                          ("bitmap.bmp", png, ShareType.image),
                                          ("extensionless-image", png, ShareType.image)] {
        let fallback = root.appendingPathComponent("fallback-" + name)
        try! bytes.write(to: fallback)
        let provider = UnreadableFileURLProvider()
        provider.unreadableURL = root.appendingPathComponent("sandbox-denied-" + name)
        provider.fallbackURL = fallback
        provider.registerItem(forTypeIdentifier: UTType.fileURL.identifier, loadHandler: { _, _, _ in })
        adapter.requireProviderCallback = true
        guard let payload = await adapter.parse(provider), payload.type == expectedKind,
              let copied = URL(string: payload.value) else {
          fatalError("Unreadable public.file-url fallback failed for " + name)
        }
        precondition(try! Data(contentsOf: copied) == bytes)
        adapter.requireProviderCallback = false
      }
      print("PASS: unreadable public.file-url falls back to loadFileRepresentation and preserves image type")
    }
    // Bare path string in public.file-url, real .txt URL under public.plain-text,
    // file-backed public.data over plain-text preview, symlink copy and streaming copy.
    do {
      let bare = root.appendingPathComponent("bare-path.pdf")
      let bareBytes = Data("%PDF-bare".utf8)
      try! bareBytes.write(to: bare)
      let bareProvider = EphemeralProvider()
      bareProvider.url = bare
      bareProvider.barePathString = true
      bareProvider.registerItem(forTypeIdentifier: UTType.fileURL.identifier, loadHandler: { _, _, _ in })
      adapter.requireProviderCallback = true
      guard let barePayload = await adapter.parse(bareProvider), barePayload.type == .file,
            let bareResult = URL(string: barePayload.value) else { fatalError("Bare path public.file-url failed") }
      precondition(try! Data(contentsOf: bareResult) == bareBytes)

      let txt = root.appendingPathComponent("readme.txt")
      let txtBytes = Data("large text file content".utf8)
      try! txtBytes.write(to: txt)
      let txtProvider = EphemeralProvider()
      txtProvider.url = txt
      txtProvider.registerItem(forTypeIdentifier: UTType.plainText.identifier, loadHandler: { _, _, _ in })
      guard let txtPayload = await adapter.parse(txtProvider), txtPayload.type == .file,
            let txtResult = URL(string: txtPayload.value) else { fatalError("Plain-text file URL did not stay a file") }
      precondition(txtResult.lastPathComponent == "readme.txt" && (try! Data(contentsOf: txtResult)) == txtBytes)
      adapter.requireProviderCallback = false

      let bin = root.appendingPathComponent("custom.dat")
      let binBytes = Data([0x01, 0x02, 0x03, 0x04])
      try! binBytes.write(to: bin)
      let dataProvider = NSItemProvider()
      dataProvider.registerFileRepresentation(forTypeIdentifier: UTType.data.identifier, fileOptions: [], visibility: .all) { done in
        done(bin, false, nil); return nil
      }
      dataProvider.registerItem(forTypeIdentifier: UTType.plainText.identifier, loadHandler: { done, _, _ in
        done?("custom.dat preview" as NSString, nil)
      })
      guard let dataPayload = await adapter.parse(dataProvider), dataPayload.type == .file,
            let dataResult = URL(string: dataPayload.value) else { fatalError("File-backed public.data lost to text preview") }
      precondition(try! Data(contentsOf: dataResult) == binBytes)

      // Symlink resolution + multi-chunk (>64 KB) streaming copy.
      let largeBytes = Data((0..<150_000).map { UInt8($0 % 251) })
      let realTarget = root.appendingPathComponent("real-target.bin")
      try! largeBytes.write(to: realTarget)
      let symlink = root.appendingPathComponent("link-to-target.bin")
      try! FileManager.default.createSymbolicLink(at: symlink, withDestinationURL: realTarget)
      let symlinkDest = root.appendingPathComponent("symlink-copied.bin")
      precondition(try! adapter.copyRegular(from: symlink, to: symlinkDest))
      precondition(try! Data(contentsOf: symlinkDest) == largeBytes)
      let streamedDest = root.appendingPathComponent("streamed.bin")
      try! adapter.streamCopy(from: realTarget, to: streamedDest)
      precondition(try! Data(contentsOf: streamedDest) == largeBytes)
      print("PASS: bare path file-url, plain-text file URL, public.data file over text preview, and symlink/stream copy")
    }
    // Safari preprocessing envelope with missing URL must fall back to UTType.url
    // instead of saving a .plist file attachment.
    do {
      let emptySafari = NSItemProvider()
      emptySafari.registerItem(forTypeIdentifier: UTType.propertyList.identifier, loadHandler: { done, _, _ in
        done?([NSExtensionJavaScriptPreprocessingResultsKey: ["title": "Fallback Page", "url": ""]] as NSDictionary, nil)
      })
      emptySafari.registerItem(forTypeIdentifier: UTType.url.identifier, loadHandler: { done, _, _ in
        done?(NSURL(string: "https://example.com/fallback-url")!, nil)
      })
      guard let fallback = await adapter.parse(emptySafari) else { fatalError("Empty Safari envelope failed to fall back") }
      precondition(fallback.type == .url && fallback.value == "https://example.com/fallback-url", "Safari envelope turned into plist attachment")

      // Rich-text preview (RTF/HTML) paired with plain-text stays text; standalone HTML stays a file.
      let richNote = NSItemProvider()
      richNote.registerDataRepresentation(forTypeIdentifier: UTType.rtf.identifier, visibility: .all) { done in
        done(Data("{\\\\rtf1 Note preview}".utf8), nil); return nil
      }
      richNote.registerDataRepresentation(forTypeIdentifier: UTType.html.identifier, visibility: .all) { done in
        done(Data("<p>Note preview</p>".utf8), nil); return nil
      }
      richNote.registerItem(forTypeIdentifier: UTType.plainText.identifier, loadHandler: { done, _, _ in
        done?("Plain note body" as NSString, nil)
      })
      guard let notePayload = await adapter.parse(richNote) else { fatalError("Rich note failed") }
      precondition(notePayload.type == .text && notePayload.value == "Plain note body", "Rich text preview turned plain note into file")

      let standaloneHtml = NSItemProvider()
      standaloneHtml.suggestedName = "report.html"
      standaloneHtml.registerDataRepresentation(forTypeIdentifier: UTType.html.identifier, visibility: .all) { done in
        done(Data("<h1>Report</h1>".utf8), nil); return nil
      }
      guard let htmlPayload = await adapter.parse(standaloneHtml), htmlPayload.type == .file else {
        fatalError("Standalone HTML should remain a file")
      }

      // Auxiliary private metadata provider with no exportable UTI is recognized as skippable.
      let aux = NSItemProvider()
      aux.registerItem(forTypeIdentifier: "com.example.private-link-metadata", loadHandler: { done, _, _ in
        done?(nil, nil)
      })
      precondition(adapter.isAuxiliaryUnsupported(aux), "Private non-exportable metadata should be classified as auxiliary")
      let realMedia = NSItemProvider()
      realMedia.registerDataRepresentation(forTypeIdentifier: UTType.mpeg4Movie.identifier, visibility: .all) { done in
        done(nil, nil); return nil
      }
      precondition(!adapter.isAuxiliaryUnsupported(realMedia), "Exportable media provider must not be classified as auxiliary")
      print("PASS: Safari empty-URL fallback, rich-text preview filtering, and auxiliary provider classification")
    }
    print("PASS: concrete Markdown/source files and plain text previews")
  }
}
`;
const dir = mkdtempSync(join(tmpdir(), 'cindy-share-formats-'));
try {
  const file = join(dir, 'Formats.swift');
  const binary = join(dir, 'formats');
  writeFileSync(file, harness);
  for (const [command, args, timeout] of [
    ['swiftc', ['-parse-as-library', file, '-o', binary], 60_000],
    [binary, [dir, process.argv[2] ?? "all"], 15_000],
    ['swiftc', [
      join(dirname(fileURLToPath(import.meta.url)), '../modules/cindy-incoming-share/ios/IncomingShareFailure.swift'),
      join(dirname(fileURLToPath(import.meta.url)), 'test-incoming-share-failure.swift'),
      '-o', join(dir, 'failure'),
    ], 30_000],
    [join(dir, 'failure'), [], 15_000],
    ['swiftc', [
      join(dirname(fileURLToPath(import.meta.url)), '../modules/cindy-incoming-share/ios/IncomingShareSlot.swift'),
      join(dirname(fileURLToPath(import.meta.url)), 'test-incoming-share-slot.swift'),
      '-o', join(dir, 'slot'),
    ], 30_000],
    [join(dir, 'slot'), [], 15_000],
    ['swiftc', [
      join(dirname(fileURLToPath(import.meta.url)), '../modules/cindy-incoming-share/ios/IncomingShareSlot.swift'),
      join(dirname(fileURLToPath(import.meta.url)), '../modules/cindy-incoming-share/ios/IncomingShareOpenFileIntake.swift'),
      join(dirname(fileURLToPath(import.meta.url)), 'test-incoming-share-open-file.swift'),
      '-o', join(dir, 'open-file'),
    ], 30_000],
    [join(dir, 'open-file'), [], 15_000],
  ]) {
    const result = spawnSync(command, args, { stdio: 'inherit', timeout, killSignal: 'SIGKILL' });
    if (result.error?.code === 'ENOENT' && command === 'swiftc') process.exitCode = 77;
    else if (result.error) throw result.error;
    else if (result.status !== 0) process.exitCode = 1;
    if (process.exitCode) break;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
