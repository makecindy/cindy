import ExpoModulesCore
import Foundation

public final class CindyCompressionModule: Module {
  private let queue = DispatchQueue(label: "app.cindy.compression", qos: .userInitiated)

  public func definition() -> ModuleDefinition {
    Name("CindyCompression")

    AsyncFunction("gunzipBase64") { (base64: String, maxChars: Int) throws -> String in
      do {
        return try CindyGzipDecoder.gunzipBase64(base64, maxChars: maxChars)
      } catch CindyGzipError.limitExceeded {
        throw Exception(
          name: "DECOMPRESSED_LIMIT_EXCEEDED",
          description: "decompressed text exceeds limit"
        )
      } catch CindyGzipError.invalidBase64 {
        throw Exception(
          name: "INVALID_BASE64",
          description: "invalid base64 payload"
        )
      } catch {
        throw Exception(
          name: "GZIP_DECODE_FAILED",
          description: "gzip decode failed"
        )
      }
    }.runOnQueue(queue)
  }
}
