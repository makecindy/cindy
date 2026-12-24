import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const source = readFileSync(
  new URL('../apps/mobile/modules/cindy-composer/ios/ComposerImageDropZoneView.swift', import.meta.url),
  'utf8',
);

const helperStart = source.indexOf('struct LoadedDropImage {');
const helperEnd = source.indexOf('final class ComposerImageTextDropBridge:');
if (helperStart < 0 || helperEnd <= helperStart) {
  throw new Error('Missing LoadedDropImage / ComposerImageDropHelper section');
}

const helperSlice = source
  .slice(helperStart, helperEnd)
  .replace(/import ExpoModulesCore\n?/g, '')
  .replace(/\bUIDropSession\b/g, 'MockDropSession')
  .replace(/\bUIImage\b/g, 'MockUIImage');

const driver = String.raw`
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

final class MockUIImage: NSObject, NSSecureCoding, NSItemProviderReading {
  static var supportsSecureCoding: Bool { true }
  let pngBytes: Data
  init(pngBytes: Data) { self.pngBytes = pngBytes }
  required init?(coder: NSCoder) { return nil }
  func encode(with coder: NSCoder) {}
  func pngData() -> Data? { pngBytes }
  func jpegData(compressionQuality: CGFloat) -> Data? { pngBytes }
  static var readableTypeIdentifiersForItemProvider: [String] { [UTType.png.identifier] }
  static func object(withItemProviderData data: Data, typeIdentifier: String) throws -> Self {
    Self(pngBytes: data)
  }
}

struct MockDragItem {
  let itemProvider: NSItemProvider
}

final class MockDropSession {
  let items: [MockDragItem]
  init(providers: [NSItemProvider]) {
    self.items = providers.map { MockDragItem(itemProvider: $0) }
  }
}

__HELPER__

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
  if !condition() { fatalError("FAIL: \(message)") }
}

func makePngData(width: Int, height: Int, r: UInt8) -> Data {
  let bytesPerRow = width * 4
  var pixels = Data(count: bytesPerRow * height)
  pixels.withUnsafeMutableBytes { raw in
    let ptr = raw.bindMemory(to: UInt8.self)
    for i in stride(from: 0, to: ptr.count, by: 4) {
      ptr[i] = r
      ptr[i + 1] = 120
      ptr[i + 2] = 200
      ptr[i + 3] = 255
    }
  }
  let colorSpace = CGColorSpaceCreateDeviceRGB()
  let ctx = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: bytesPerRow,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  )!
  _ = pixels.withUnsafeBytes { raw in
    memcpy(ctx.data!, raw.baseAddress!, bytesPerRow * height)
  }
  let cgImage = ctx.makeImage()!
  let out = NSMutableData()
  let dest = CGImageDestinationCreateWithData(out as CFMutableData, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, cgImage, nil)
  check(CGImageDestinationFinalize(dest), "encode png")
  return out as Data
}

let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("cindy-drop-test-\(UUID().uuidString)", isDirectory: true)
try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmpDir) }

let png1 = makePngData(width: 12, height: 8, r: 240)
let png2 = makePngData(width: 6, height: 10, r: 30)

let pngFile = tmpDir.appendingPathComponent("source-a.png")
try png1.write(to: pngFile)
let svgFile = tmpDir.appendingPathComponent("vector.svg")
try Data("<svg xmlns='http://www.w3.org/2000/svg'></svg>".utf8).write(to: svgFile)
let textFile = tmpDir.appendingPathComponent("note.txt")
try Data("hello".utf8).write(to: textFile)
let corruptFile = tmpDir.appendingPathComponent("corrupt.png")
try Data("not-an-image".utf8).write(to: corruptFile)

check(ComposerImageDropHelper.isRasterImageType(.png), "png is raster")
check(ComposerImageDropHelper.isRasterImageType(.heic), "heic is raster")
check(!ComposerImageDropHelper.isRasterImageType(.svg), "svg excluded from raster")
check(!ComposerImageDropHelper.isRasterImageType(.plainText), "plainText excluded")

check(
  ComposerImageDropHelper.sanitizeFileName(suggestedName: "../../etc/passwd.png", resolvedExtension: "png", index: 0) == "passwd.png",
  "path traversal sanitized"
)
check(
  ComposerImageDropHelper.sanitizeFileName(suggestedName: "..", resolvedExtension: "heic", index: 2) == "dropped-image-3.heic",
  "dotdot falls back to indexed name"
)
check(
  ComposerImageDropHelper.sanitizeFileName(suggestedName: "IMG_1234", resolvedExtension: "jpeg", index: 0) == "IMG_1234.jpeg",
  "extension appended cleanly"
)

let fileProvider = NSItemProvider()
fileProvider.suggestedName = "safari-shot"
fileProvider.registerFileRepresentation(forTypeIdentifier: UTType.png.identifier, fileOptions: [], visibility: .all) { handler in
  handler(pngFile, false, nil)
  return nil
}
fileProvider.registerDataRepresentation(forTypeIdentifier: UTType.url.identifier, visibility: .all) { handler in
  handler(Data("https://example.com/a.png".utf8), nil)
  return nil
}

let dataOnlyProvider = NSItemProvider()
dataOnlyProvider.suggestedName = "clipboard-img"
dataOnlyProvider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { handler in
  handler(png2, nil)
  return nil
}

let duplicateProvider = NSItemProvider()
duplicateProvider.suggestedName = "dup-shot"
duplicateProvider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { handler in
  handler(png1, nil)
  return nil
}

let svgOnlyProvider = NSItemProvider()
svgOnlyProvider.registerDataRepresentation(forTypeIdentifier: UTType.svg.identifier, visibility: .all) { handler in
  handler(Data("<svg/>".utf8), nil)
  return nil
}

let plainTextProvider = NSItemProvider(object: "just text" as NSString)

let corruptProvider = NSItemProvider()
corruptProvider.registerFileRepresentation(forTypeIdentifier: UTType.png.identifier, fileOptions: [], visibility: .all) { handler in
  handler(corruptFile, false, nil)
  return nil
}

let session = MockDropSession(providers: [fileProvider, plainTextProvider, svgOnlyProvider, dataOnlyProvider, duplicateProvider, corruptProvider])
check(ComposerImageDropHelper.containsImage(session), "session contains image")
let filtered = ComposerImageDropHelper.imageProviders(in: session)
check(filtered.count == 4, "expected 4 raster image providers, got \(filtered.count)")
check(!ComposerImageDropHelper.containsImage(MockDropSession(providers: [plainTextProvider, svgOnlyProvider])), "text + svg session rejected")

let outDir = tmpDir.appendingPathComponent("out", isDirectory: true)
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let group = DispatchGroup()
let lock = NSLock()
var loaded = Array<LoadedDropImage?>(repeating: nil, count: filtered.count)
for (idx, provider) in filtered.enumerated() {
  group.enter()
  ComposerImageDropHelper.loadImageItem(
    from: provider,
    index: idx,
    directory: outDir,
    registerProgress: { _ in },
    isCancelled: { false },
    completion: { result in
      lock.lock()
      loaded[idx] = result
      lock.unlock()
      group.leave()
    }
  )
}
check(group.wait(timeout: .now() + 10) == .success, "loadImageItem timed out")

let valid = loaded.compactMap { $0 }
check(valid.count == 3, "expected 3 valid images (1 corrupt rejected), got \(valid.count)")
check(valid[0].fileName == "safari-shot.png", "first name")
check(valid[0].width == 12 && valid[0].height == 8, "first dimensions")
check(valid[1].fileName == "clipboard-img.png", "second name")
check(valid[1].width == 6 && valid[1].height == 10, "second dimensions")
check(valid[0].sha256 == valid[2].sha256, "duplicate sha256 matches")

let dedup = ComposerImageDropHelper.deduplicateLoadedImages(valid)
check(dedup.unique.count == 2, "deduplicated to 2 unique images")
check(dedup.dedupedCount == 1, "dedupedCount == 1")
check(dedup.droppedUris.count == 1, "1 duplicate uri scheduled for cleanup")

let cancelDir = tmpDir.appendingPathComponent("cancel", isDirectory: true)
try FileManager.default.createDirectory(at: cancelDir, withIntermediateDirectories: true)
let cancelGroup = DispatchGroup()
var cancelledResult: LoadedDropImage? = valid[0]
cancelGroup.enter()
ComposerImageDropHelper.loadImageItem(
  from: dataOnlyProvider,
  index: 0,
  directory: cancelDir,
  registerProgress: { _ in },
  isCancelled: { true },
  completion: { result in
    cancelledResult = result
    cancelGroup.leave()
  }
)
check(cancelGroup.wait(timeout: .now() + 5) == .success, "cancelled load timed out")
check(cancelledResult == nil, "cancelled load returned nil")
let leftover = (try? FileManager.default.contentsOfDirectory(atPath: cancelDir.path)) ?? []
check(leftover.isEmpty, "cancelled load left no orphan files")

print("PASS: native ComposerImageDropHelper UTI filtering, SVG exclusion, path sanitization, file/data loading, EXIF dimensions, sha256 dedup, corrupt rejection, and cancellation cleanup")
`;

const directory = mkdtempSync(join(tmpdir(), 'cindy-composer-drop-native-'));
try {
  const main = join(directory, 'main.swift');
  writeFileSync(main, driver.replace('__HELPER__', helperSlice));
  execFileSync('xcrun', ['swiftc', main, '-o', join(directory, 'test')], { stdio: 'inherit' });
  execFileSync(join(directory, 'test'), [], { stdio: 'inherit' });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
