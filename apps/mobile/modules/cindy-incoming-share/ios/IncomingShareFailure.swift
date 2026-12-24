import Foundation
import Darwin

struct IncomingShareFailureInfo: Equatable {
  let code: String
  let description: String
}

enum IncomingShareFailure {
  static let busy = "INCOMING_SHARE_BUSY"
  static let dataLost = "INCOMING_SHARE_DATA_LOST"
  static let systemCancelled = "INCOMING_SHARE_SYSTEM_CANCELLED"
  static let ackFailed = "INCOMING_SHARE_ACK_FAILED"

  static func info(for error: Error) -> IncomingShareFailureInfo {
    if let posix = error as? POSIXError {
      let code = posix.code.rawValue
      if code == EAGAIN || code == EWOULDBLOCK {
        return IncomingShareFailureInfo(code: busy, description: "Incoming share slot is busy")
      }
      if code == ENOENT || code == EINVAL {
        return IncomingShareFailureInfo(code: dataLost, description: "Incoming share data is missing")
      }
      if code == ECANCELED {
        return IncomingShareFailureInfo(code: systemCancelled, description: "Incoming share operation was cancelled")
      }
    }
    return IncomingShareFailureInfo(code: ackFailed, description: "Incoming share operation failed")
  }
}
