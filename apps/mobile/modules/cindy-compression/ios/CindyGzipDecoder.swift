import Foundation
import zlib

public enum CindyGzipError: Error, Equatable {
  case limitExceeded
  case invalidBase64
  case invalidGzip
}

public enum CindyGzipDecoder {
  private static let chunkSize = 32 * 1024

  /// Decodes a base64-encoded gzip stream into UTF-8 text while enforcing a strict
  /// UTF-16 code-unit ceiling (`maxChars`) matching JavaScript `string.length`.
  /// Streaming stops as soon as the inflated byte count exceeds `maxChars * 3`,
  /// preventing zip-bomb allocations before string decoding.
  public static func gunzipBase64(_ base64: String, maxChars: Int) throws -> String {
    guard maxChars >= 0 else {
      throw CindyGzipError.limitExceeded
    }
    guard let compressed = decodeBase64(base64) else {
      throw CindyGzipError.invalidBase64
    }
    guard !compressed.isEmpty, compressed.count <= Int(UInt32.max) else {
      throw CindyGzipError.invalidGzip
    }

    // Any valid or invalid UTF-8 stream uses at most 3 bytes per UTF-16 code unit
    // (1-3 byte BMP -> 1 unit, 4-byte astral -> 2 surrogate units, invalid byte -> 1 U+FFFD).
    let maxUtf8Bytes = min(maxChars, Int.max / 3) * 3

    var stream = z_stream()
    let initStatus = inflateInit2_(
      &stream,
      16 + MAX_WBITS,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else {
      throw CindyGzipError.invalidGzip
    }
    defer {
      inflateEnd(&stream)
    }

    var output = Data()
    var buffer = [UInt8](repeating: 0, count: chunkSize)
    var finished = false

    try compressed.withUnsafeBytes { rawInput in
      guard let baseAddress = rawInput.bindMemory(to: Bytef.self).baseAddress else {
        throw CindyGzipError.invalidGzip
      }
      stream.next_in = UnsafeMutablePointer(mutating: baseAddress)
      stream.avail_in = uInt(compressed.count)

      while true {
        let status: Int32 = buffer.withUnsafeMutableBufferPointer { rawOut in
          stream.next_out = rawOut.baseAddress
          stream.avail_out = uInt(chunkSize)
          return inflate(&stream, Z_NO_FLUSH)
        }

        let produced = chunkSize - Int(stream.avail_out)
        if produced > 0 {
          if produced > maxUtf8Bytes - output.count {
            throw CindyGzipError.limitExceeded
          }
          output.append(contentsOf: buffer[0..<produced])
        }

        if status == Z_STREAM_END {
          if stream.avail_in > 0 {
            guard inflateReset(&stream) == Z_OK else {
              throw CindyGzipError.invalidGzip
            }
            continue
          }
          finished = true
          break
        }

        if status == Z_OK {
          if produced == 0 && stream.avail_in == 0 {
            throw CindyGzipError.invalidGzip
          }
          continue
        }

        if status == Z_BUF_ERROR {
          if stream.avail_in == 0 {
            throw CindyGzipError.invalidGzip
          }
          continue
        }

        throw CindyGzipError.invalidGzip
      }
    }

    guard finished else {
      throw CindyGzipError.invalidGzip
    }

    let text = String(decoding: output, as: UTF8.self)
    if text.utf16.count > maxChars {
      throw CindyGzipError.limitExceeded
    }
    return text
  }

  private static func decodeBase64(_ input: String) -> Data? {
    if let direct = Data(base64Encoded: input) {
      return direct
    }
    // Filter on unicodeScalars (not Character) so CRLF ("\r\n", a single grapheme cluster in Swift) is stripped.
    let stripped = String(input.unicodeScalars.filter {
      $0 != " " && $0 != "\n" && $0 != "\r" && $0 != "\t"
    })
    guard stripped.unicodeScalars.count != input.unicodeScalars.count else {
      return nil
    }
    return Data(base64Encoded: stripped)
  }
}
