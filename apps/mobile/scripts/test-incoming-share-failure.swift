import Foundation
import Darwin

@main
enum IncomingShareFailureTest {
  static func main() {
    func info(_ code: Int32) -> IncomingShareFailureInfo {
      IncomingShareFailure.info(for: POSIXError(POSIXErrorCode(rawValue: code)!))
    }
    precondition(info(EAGAIN) == IncomingShareFailureInfo(code: "INCOMING_SHARE_BUSY", description: "Incoming share slot is busy"))
    precondition(info(EWOULDBLOCK) == IncomingShareFailureInfo(code: "INCOMING_SHARE_BUSY", description: "Incoming share slot is busy"))
    precondition(info(ENOENT) == IncomingShareFailureInfo(code: "INCOMING_SHARE_ACK_FAILED", description: "Incoming share operation failed"))
    precondition(info(EINVAL) == IncomingShareFailureInfo(code: "INCOMING_SHARE_ACK_FAILED", description: "Incoming share operation failed"))
    precondition(info(ECANCELED) == IncomingShareFailureInfo(code: "INCOMING_SHARE_SYSTEM_CANCELLED", description: "Incoming share operation was cancelled"))
    precondition(info(EIO) == IncomingShareFailureInfo(code: "INCOMING_SHARE_ACK_FAILED", description: "Incoming share operation failed"))
    precondition(IncomingShareFailure.info(for: CocoaError(.fileReadNoSuchFile)) == IncomingShareFailureInfo(code: "INCOMING_SHARE_ACK_FAILED", description: "Incoming share operation failed"))
    print("PASS: incoming share native failure classification")
  }
}
