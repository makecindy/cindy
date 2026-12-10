import ExpoModulesCore
import Photos
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import ImageIO

public final class CindyPhotoPickerModule: Module {
  private struct PhotoSelection {
    let provider: NSItemProvider
    let assetIdentifier: String?
  }

  private struct PhotoLoadOptions {
    let maxLongEdge: Int
    let minShortEdge: Int
    let maxPixels: Int
    let jpegQuality: Double
    let transcodeJpegQuality: Double
  }

  private var picker: PHPickerViewController?
  private var pickerDelegate: PhotoPickerDelegate?
  private var pickerPromise: Promise?
  private var selections: [String: PhotoSelection] = [:]
  private var loads: [String: PhotoLoad] = [:]

  public func definition() -> ModuleDefinition {
    Name("CindyPhotoPicker")
    AsyncFunction("pick") { (limit: Int, promise: Promise) in
      self.present(limit: limit, promise: promise)
    }.runOnQueue(.main)
    AsyncFunction("pickMedia") { (limit: Int, promise: Promise) in
      self.present(limit: limit, includeVideos: true, promise: promise)
    }.runOnQueue(.main)
    AsyncFunction("load") { (id: String, options: [String: Any]?, promise: Promise) in
      self.load(id: id, options: options, promise: promise)
    }.runOnQueue(.main)
    AsyncFunction("loadWithOptions") { (id: String, options: [String: Any]?, promise: Promise) in
      self.load(id: id, options: options, promise: promise)
    }.runOnQueue(.main)
    AsyncFunction("cancel") { (id: String) in
      self.cancel(id: id)
    }.runOnQueue(.main)
    AsyncFunction("release") { (id: String) in
      self.selections.removeValue(forKey: id)
      self.cancel(id: id)
    }.runOnQueue(.main)
    OnDestroy {
      DispatchQueue.main.async {
        self.pickerPromise?.resolve([])
        self.pickerPromise = nil
        self.picker?.dismiss(animated: false)
        self.picker = nil
        self.pickerDelegate = nil
        self.selections.removeAll()
        for id in Array(self.loads.keys) { self.cancel(id: id) }
      }
    }
  }

  private func present(limit: Int, includeVideos: Bool = false, promise: Promise) {
    guard picker == nil else {
      promise.reject("ERR_PHOTO_PICKER_BUSY", "Photo picker is already open.")
      return
    }
    guard let presenter = appContext?.utilities?.currentViewController() else {
      promise.reject("ERR_PHOTO_PICKER_PRESENTER", "No view controller for photo picker.")
      return
    }
    var configuration = PHPickerConfiguration(photoLibrary: .shared())
    configuration.filter = includeVideos ? .any(of: [.images, .videos]) : .images
    configuration.selection = .ordered
    configuration.selectionLimit = max(1, limit)
    configuration.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: configuration)
    let delegate = PhotoPickerDelegate { [weak self, weak picker] results in
      guard let self, let picker, self.picker === picker else { return }
      let selected = results.enumerated().map { index, result -> [String: Any] in
        let id = UUID().uuidString
        self.selections[id] = PhotoSelection(provider: result.itemProvider, assetIdentifier: result.assetIdentifier)
        let isVideo = self.representationType(result.itemProvider) == .movie
        var value: [String: Any] = [
          "id": id,
          "name": result.itemProvider.suggestedName ?? "photo-\(index + 1)",
          "previewUri": "",
          "mediaType": isVideo ? "video" : "image"
        ]
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if !isVideo, (status == .authorized || status == .limited), let assetID = result.assetIdentifier,
           let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetID], options: nil).firstObject {
          value["width"] = asset.pixelWidth
          value["height"] = asset.pixelHeight
          let options = PHImageRequestOptions()
          options.isNetworkAccessAllowed = false
          options.isSynchronous = true
          options.deliveryMode = .fastFormat
          options.resizeMode = .fast
          PHImageManager.default().requestImage(
            for: asset, targetSize: CGSize(width: 216, height: 216),
            contentMode: .aspectFit, options: options
          ) { image, _ in
            if let data = image?.jpegData(compressionQuality: 0.7) {
              value["previewUri"] = "data:image/jpeg;base64,\(data.base64EncodedString())"
            }
          }
        }
        return value
      }
      self.pickerPromise?.resolve(selected)
      self.pickerPromise = nil
      self.picker = nil
      self.pickerDelegate = nil
      picker.dismiss(animated: true)
    }
    picker.delegate = delegate
    picker.presentationController?.delegate = delegate
    self.picker = picker
    pickerDelegate = delegate
    pickerPromise = promise
    presenter.present(picker, animated: true)
    picker.presentationController?.delegate = delegate
  }

  private func representationType(_ provider: NSItemProvider) -> UTType {
    if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) { return .image }
    return .movie
  }

  private func load(id: String, options: [String: Any]?, promise: Promise) {
    guard let selection = selections[id] else {
      promise.reject("ERR_PHOTO_SELECTION_RELEASED", "Photo selection is no longer available.")
      return
    }
    guard loads[id] == nil else {
      promise.reject("ERR_PHOTO_LOAD_BUSY", "Photo is already loading.")
      return
    }
    let load = PhotoLoad(promise: promise)
    loads[id] = load
    let representation = representationType(selection.provider)
    let exportOptions = representation == .image ? Self.parseLoadOptions(options) : nil
    if representation == .image,
       let exportOptions,
       !Self.providerPreservesOriginalFormat(selection.provider),
       let asset = Self.authorizedPhotoAsset(for: selection.assetIdentifier),
       let targetSize = Self.photoManagerExportTargetSize(for: asset, options: exportOptions) {
      loadViaPhotoManager(id: id, selection: selection, asset: asset, targetSize: targetSize, exportOptions: exportOptions, load: load)
      return
    }
    loadViaItemProvider(
      id: id,
      provider: selection.provider,
      representation: representation,
      exportOptions: representation == .image && !Self.providerPreservesOriginalFormat(selection.provider) ? exportOptions : nil,
      load: load
    )
  }

  private func loadViaPhotoManager(
    id: String,
    selection: PhotoSelection,
    asset: PHAsset,
    targetSize: CGSize,
    exportOptions: PhotoLoadOptions,
    load: PhotoLoad
  ) {
    let requestOptions = PHImageRequestOptions()
    requestOptions.isNetworkAccessAllowed = true
    requestOptions.isSynchronous = false
    requestOptions.deliveryMode = .highQualityFormat
    requestOptions.resizeMode = .exact
    let requestId = PHImageManager.default().requestImage(
      for: asset,
      targetSize: targetSize,
      contentMode: .aspectFit,
      options: requestOptions
    ) { [weak self] image, info in
      if (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
      if (info?[PHImageCancelledKey] as? Bool) == true { return }
      DispatchQueue.global(qos: .userInitiated).async {
        var exported: (url: URL, size: Int, width: Int?, height: Int?)?
        if let image, let cgImage = image.cgImage, !Self.cgImageHasAlpha(cgImage),
           let jpegData = image.jpegData(compressionQuality: exportOptions.transcodeJpegQuality) {
          do {
            let directory = try Self.pickerCacheDirectory()
            let target = directory.appendingPathComponent("cindy-photo-\(UUID().uuidString)").appendingPathExtension("jpg")
            do {
              try jpegData.write(to: target, options: .atomic)
            } catch {
              try? FileManager.default.removeItem(at: target)
              throw error
            }
            let dimensions = Self.imageDimensions(at: target)
            exported = (target, jpegData.count, dimensions?.width, dimensions?.height)
          } catch {
            exported = nil
          }
        }
        DispatchQueue.main.async {
          guard let self, self.loads[id] === load, !load.cancelled else {
            if let exported { try? FileManager.default.removeItem(at: exported.url) }
            return
          }
          guard let exported else {
            load.imageRequestId = nil
            self.loadViaItemProvider(id: id, provider: selection.provider, representation: .image, exportOptions: nil, load: load)
            return
          }
          self.loads.removeValue(forKey: id)
          let baseName = Self.baseFileName(for: selection.provider)
          var result: [String: Any] = [
            "uri": exported.url.absoluteString,
            "fileName": "\(baseName).jpg",
            "mimeType": "image/jpeg",
            "fileSize": exported.size,
            "optimized": true
          ]
          if let width = exported.width, let height = exported.height {
            result["width"] = width
            result["height"] = height
          }
          load.promise.resolve(result)
        }
      }
    }
    load.imageRequestId = requestId
  }

  private func loadViaItemProvider(
    id: String,
    provider: NSItemProvider,
    representation: UTType,
    exportOptions: PhotoLoadOptions?,
    load: PhotoLoad
  ) {
    load.progress = provider.loadFileRepresentation(forTypeIdentifier: representation.identifier) { [weak self] url, error in
      var copy: URL?
      var optimized = false
      var optimizedDimensions: (width: Int, height: Int)?
      var failure = error
      if let url, failure == nil {
        do {
          let directory = try Self.pickerCacheDirectory()
          if representation == .image, let exportOptions,
             let exported = Self.exportOptimizedJpeg(from: url, toDirectory: directory, options: exportOptions) {
            copy = exported.url
            optimized = true
            optimizedDimensions = (exported.width, exported.height)
          } else {
            let target = directory.appendingPathComponent("cindy-photo-\(UUID().uuidString)")
              .appendingPathExtension(url.pathExtension)
            do {
              try FileManager.default.copyItem(at: url, to: target)
            } catch {
              try? FileManager.default.removeItem(at: target)
              throw error
            }
            copy = target
          }
        } catch { failure = error }
      }
      let copied = copy
      let wasOptimized = optimized
      let dimensions = optimizedDimensions
      let loadError = failure
      DispatchQueue.main.async {
        guard let self, self.loads[id] === load, !load.cancelled else {
          if let copied { try? FileManager.default.removeItem(at: copied) }
          return
        }
        self.loads.removeValue(forKey: id)
        guard let copied, loadError == nil else {
          load.promise.reject("ERR_PHOTO_LOAD", loadError?.localizedDescription ?? "Unable to read photo.")
          return
        }
        let type = UTType(filenameExtension: copied.pathExtension)
        let name = Self.baseFileName(for: provider)
        let size = (try? copied.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        var result: [String: Any] = [
          "uri": copied.absoluteString,
          "fileName": copied.pathExtension.isEmpty ? name : "\(name).\(copied.pathExtension)",
          "mimeType": wasOptimized ? "image/jpeg" : (type?.preferredMIMEType ?? "application/octet-stream"),
          "fileSize": size
        ]
        if wasOptimized {
          result["optimized"] = true
        }
        if let dimensions {
          result["width"] = dimensions.width
          result["height"] = dimensions.height
        } else if representation == .image, let measured = Self.imageDimensions(at: copied) {
          result["width"] = measured.width
          result["height"] = measured.height
        }
        load.promise.resolve(result)
      }
    }
  }

  private func cancel(id: String) {
    guard let load = loads.removeValue(forKey: id) else { return }
    load.cancelled = true
    load.progress?.cancel()
    if let requestId = load.imageRequestId {
      PHImageManager.default().cancelImageRequest(requestId)
    }
    load.promise.reject("ERR_PHOTO_CANCELLED", "Photo loading was cancelled.")
  }

  private static func parseLoadOptions(_ raw: [String: Any]?) -> PhotoLoadOptions? {
    guard let raw, let maxRaw = (raw["maxLongEdge"] as? NSNumber)?.doubleValue,
          maxRaw.isFinite, maxRaw > 0 else { return nil }
    let maxLongEdge = min(16_384, max(1, Int(maxRaw.rounded())))
    let minShortRaw = (raw["minShortEdge"] as? NSNumber)?.doubleValue ?? 0
    let minShortEdge = minShortRaw.isFinite && minShortRaw > 0 ? Int(minShortRaw.rounded()) : 0
    let maxPixelsRaw = (raw["maxPixels"] as? NSNumber)?.doubleValue ?? 0
    let maxPixels = maxPixelsRaw.isFinite && maxPixelsRaw > 0 ? Int(maxPixelsRaw.rounded()) : 0
    let qualityRaw = (raw["jpegQuality"] as? NSNumber)?.doubleValue ?? 0.8
    let jpegQuality = qualityRaw.isFinite ? min(1.0, max(0.1, qualityRaw)) : 0.8
    let transcodeRaw = (raw["transcodeJpegQuality"] as? NSNumber)?.doubleValue ?? 0.9
    let transcodeJpegQuality = transcodeRaw.isFinite ? min(1.0, max(0.1, transcodeRaw)) : 0.9
    return PhotoLoadOptions(
      maxLongEdge: maxLongEdge,
      minShortEdge: minShortEdge,
      maxPixels: maxPixels,
      jpegQuality: jpegQuality,
      transcodeJpegQuality: transcodeJpegQuality
    )
  }

  private static func providerPreservesOriginalFormat(_ provider: NSItemProvider) -> Bool {
    provider.hasItemConformingToTypeIdentifier(UTType.gif.identifier)
      || provider.hasItemConformingToTypeIdentifier(UTType.png.identifier)
      || provider.hasItemConformingToTypeIdentifier(UTType.webP.identifier)
  }

  private static func utiPreservesOriginalFormat(_ uti: String) -> Bool {
    guard let type = UTType(uti) else { return false }
    return type.conforms(to: .gif) || type.conforms(to: .png) || type.conforms(to: .webP)
  }

  private static func utiIsJpeg(_ uti: String) -> Bool {
    guard let type = UTType(uti) else { return false }
    return type.conforms(to: .jpeg)
  }

  private static func authorizedPhotoAsset(for identifier: String?) -> PHAsset? {
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    guard (status == .authorized || status == .limited), let identifier else { return nil }
    return PHAsset.fetchAssets(withLocalIdentifiers: [identifier], options: nil).firstObject
  }

  private static func primaryPhotoResourceUti(for asset: PHAsset) -> String? {
    let resources = PHAssetResource.assetResources(for: asset)
    if let full = resources.first(where: { $0.type == .fullSizePhoto }) {
      return full.uniformTypeIdentifier
    }
    if let photo = resources.first(where: { $0.type == .photo }) {
      return photo.uniformTypeIdentifier
    }
    return resources.first?.uniformTypeIdentifier
  }

  private static func photoManagerExportTargetSize(for asset: PHAsset, options: PhotoLoadOptions) -> CGSize? {
    guard asset.pixelWidth > 0, asset.pixelHeight > 0 else { return nil }
    guard let uti = primaryPhotoResourceUti(for: asset) else { return nil }
    if utiPreservesOriginalFormat(uti) || utiIsJpeg(uti) { return nil }
    let targetLong = effectiveTargetLongEdge(width: asset.pixelWidth, height: asset.pixelHeight, options: options)
    if let targetLong {
      let longEdge = max(asset.pixelWidth, asset.pixelHeight)
      let scale = Double(targetLong) / Double(longEdge)
      return CGSize(
        width: max(1, Int((Double(asset.pixelWidth) * scale).rounded())),
        height: max(1, Int((Double(asset.pixelHeight) * scale).rounded()))
      )
    }
    return CGSize(width: asset.pixelWidth, height: asset.pixelHeight)
  }

  private static func effectiveTargetLongEdge(width: Int, height: Int, options: PhotoLoadOptions) -> Int? {
    guard width > 0, height > 0 else { return nil }
    let longEdge = max(width, height)
    let shortEdge = min(width, height)
    let totalPixels = Int64(width) * Int64(height)
    let hardMaxLongEdge = 16_384
    let maxLongEdge = min(max(1, options.maxLongEdge), hardMaxLongEdge)
    let maxPixels: Int64 = options.maxPixels > 0 ? Int64(options.maxPixels) : Int64.max
    if longEdge <= maxLongEdge && totalPixels <= maxPixels { return nil }
    var scale = Double(maxLongEdge) / Double(longEdge)
    if options.minShortEdge > 0 {
      let shortFloor = min(shortEdge, options.minShortEdge)
      if Double(shortEdge) * scale < Double(shortFloor) {
        scale = Double(shortFloor) / Double(shortEdge)
      }
    }
    if options.maxPixels > 0 && Double(totalPixels) * scale * scale > Double(maxPixels) {
      scale = min(scale, sqrt(Double(maxPixels) / Double(totalPixels)))
    }
    if Double(longEdge) * scale > Double(hardMaxLongEdge) {
      scale = min(scale, Double(hardMaxLongEdge) / Double(longEdge))
    }
    if scale >= 1.0 { return nil }
    let roundedLong = min(max(1, Int((Double(longEdge) * scale).rounded())), hardMaxLongEdge)
    let shortUpperBound = max(1, Int(ceil(Double(shortEdge) * Double(roundedLong) / Double(longEdge))))
    let targetLong = options.maxPixels > 0
      ? max(1, min(roundedLong, Int(maxPixels / Int64(shortUpperBound))))
      : roundedLong
    return targetLong < longEdge ? targetLong : nil
  }

  private static func exportOptimizedJpeg(
    from sourceUrl: URL,
    toDirectory directory: URL,
    options: PhotoLoadOptions
  ) -> (url: URL, width: Int, height: Int)? {
    guard let source = CGImageSourceCreateWithURL(sourceUrl as CFURL, nil) else { return nil }
    let sourceUti = CGImageSourceGetType(source) as String?
    if let sourceUti, utiPreservesOriginalFormat(sourceUti) {
      return nil
    }
    let sourceIsJpeg = sourceUti.map(utiIsJpeg) ?? false
    let sourceSize = (try? sourceUrl.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    if sourceIsJpeg && sourceSize <= 0 {
      return nil
    }
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let rawWidth = properties[kCGImagePropertyPixelWidth] as? Int,
          let rawHeight = properties[kCGImagePropertyPixelHeight] as? Int,
          rawWidth > 0, rawHeight > 0 else { return nil }
    if (properties[kCGImagePropertyHasAlpha] as? Bool) == true { return nil }
    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    let rotated = (5...8).contains(orientation)
    let width = rotated ? rawHeight : rawWidth
    let height = rotated ? rawWidth : rawHeight
    let targetLong = effectiveTargetLongEdge(width: width, height: height, options: options)
    if targetLong == nil && sourceIsJpeg {
      return nil
    }
    let maxPixelSize = targetLong ?? max(width, height)
    let thumbOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true
    ]
    guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary),
          !cgImageHasAlpha(thumbnail) else { return nil }
    let target = directory.appendingPathComponent("cindy-photo-\(UUID().uuidString)").appendingPathExtension("jpg")
    guard let destination = CGImageDestinationCreateWithURL(target as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
      return nil
    }
    let compressionQuality = sourceIsJpeg ? options.jpegQuality : options.transcodeJpegQuality
    let destOptions: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: compressionQuality]
    CGImageDestinationAddImage(destination, thumbnail, destOptions as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      try? FileManager.default.removeItem(at: target)
      return nil
    }
    let exportedSize = (try? target.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard shouldKeepOptimizedExport(
      sourceIsWhitelisted: sourceIsJpeg,
      sourceSize: sourceSize,
      exportedSize: exportedSize
    ) else {
      try? FileManager.default.removeItem(at: target)
      return nil
    }
    return (target, thumbnail.width, thumbnail.height)
  }

  private static func shouldKeepOptimizedExport(
    sourceIsWhitelisted: Bool,
    sourceSize: Int,
    exportedSize: Int
  ) -> Bool {
    guard exportedSize > 0 else { return false }
    if sourceIsWhitelisted {
      return sourceSize > 0 && exportedSize < sourceSize
    }
    return true
  }

  private static func cgImageHasAlpha(_ image: CGImage) -> Bool {
    switch image.alphaInfo {
    case .first, .last, .premultipliedFirst, .premultipliedLast, .alphaOnly:
      return true
    default:
      return false
    }
  }

  private static func pickerCacheDirectory() throws -> URL {
    let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("ImagePicker", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private static func baseFileName(for provider: NSItemProvider) -> String {
    provider.suggestedName.map { URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent } ?? "photo"
  }

  private static func imageDimensions(at url: URL) -> (width: Int, height: Int)? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    let rotated = (5...8).contains(orientation)
    return (rotated ? height : width, rotated ? width : height)
  }
}

private final class PhotoLoad {
  let promise: Promise
  var progress: Progress?
  var imageRequestId: PHImageRequestID?
  var cancelled = false
  init(promise: Promise) { self.promise = promise }
}

private final class PhotoPickerDelegate: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  let onResults: ([PHPickerResult]) -> Void
  init(onResults: @escaping ([PHPickerResult]) -> Void) { self.onResults = onResults }
  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    onResults(results)
  }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onResults([])
  }
}
