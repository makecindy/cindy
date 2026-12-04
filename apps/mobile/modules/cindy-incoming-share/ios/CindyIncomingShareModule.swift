import ExpoModulesCore

public final class CindyIncomingShareModule: Module {
  private var group: String {
    get throws {
      guard let value = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String
      else { throw POSIXError(.ENOENT) }
      return value
    }
  }

  public func definition() -> ModuleDefinition {
    Name("CindyIncomingShare")
    let read = { (wait: Bool) throws -> String? in
      try IncomingShareSlot.withDefaults(group: self.group, wait: wait) { defaults in
        IncomingShareSlot.read(defaults.data(forKey: IncomingShareSlot.key)) {
          try IncomingShareSlot.clear($0, from: defaults)
        }.flatMap { String(data: $0, encoding: .utf8) }
      }
    }
    let ioQueue = DispatchQueue(label: "cindy.incoming-share.read")
    let clear = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      try IncomingShareSlot.withDefaults(group: self.group, wait: wait, retryTimeoutMs: retryTimeoutMs) { defaults in
        try IncomingShareSlot.clear(Data(expected.utf8), from: defaults)
      }
    }
    let discard = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try IncomingShareSlot.discard(bytes) { expected in
        try IncomingShareSlot.withDefaults(group: self.group, wait: wait, retryTimeoutMs: retryTimeoutMs) { defaults in
          try IncomingShareSlot.clear(expected, from: defaults)
        }
      }
    }
    let completeDiscard = { (expected: String) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try IncomingShareSlot.completeDiscard(bytes) { expected in
        try IncomingShareSlot.withDefaults(group: self.group, wait: true, retryTimeoutMs: 0) { defaults in
          guard IncomingShareSlot.isRejected(expected) else { return false }
          return try IncomingShareSlot.clear(expected, from: defaults)
        }
      }
    }
    // Foreground receipt and fallback acknowledgements can wait on the writer off
    // the JS/UI thread. Synchronous entries remain for atomic fences and old JS bundles.
    Function("readSnapshot") { () throws -> String? in try read(false) }
    AsyncFunction("readSnapshotAsync") { () throws -> String? in try read(true) }
      .runOnQueue(ioQueue)
    Function("clearSnapshot") { (expected: String) throws -> Bool in try clear(expected, false, 150) }
    AsyncFunction("clearSnapshotAsync") { (expected: String) throws -> Bool in try clear(expected, true, 0) }
      .runOnQueue(ioQueue)
    Function("rejectUnreadableSnapshot") { () throws -> Void in
      // Deliberately independent of self.group / App Group locks and I/O.
      try IncomingShareSlot.rejectUnreadable()
    }
    Function("discardSnapshot") { (expected: String) throws -> Bool in try discard(expected, false, 150) }
    AsyncFunction("completeDiscardSnapshotAsync") { (expected: String) throws -> Bool in try completeDiscard(expected) }
      .runOnQueue(ioQueue)
    Function("getShareContainerUri") { () -> String? in
      guard let group = try? self.group,
            let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return nil }
      return url.absoluteString
    }
  }
}
