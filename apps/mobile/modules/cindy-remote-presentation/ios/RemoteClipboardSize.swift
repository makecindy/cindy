import Foundation

enum RemoteClipboardSize {
  static let limit = 32 * 1024 * 1024
  static let imageBytes = 16 * 1024 * 1024
  static let imagePixels = 24_000_000.0

  static func acceptsImage(width: Double, height: Double) -> Bool {
    width.isFinite && height.isFinite && width > 0 && height > 0
      && width <= imagePixels / height
  }

  static func accepts(_ string: String) -> Bool {
    string.utf16.count <= limit
  }

  static func acceptsUTF8Bytes(_ data: Data) -> Bool {
    data.count <= limit * 3
  }
}
