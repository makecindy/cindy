import Foundation
import CoreFoundation

enum RemoteDesktopBridgeNumber {
  static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let value = number.doubleValue
    guard value.isFinite, abs(value) <= 9_007_199_254_740_991 else { return nil }
    return Int(exactly: value)
  }
}
