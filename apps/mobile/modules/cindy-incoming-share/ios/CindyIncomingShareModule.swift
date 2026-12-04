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
    let clear = { (expected: String, wait: Bool) throws -> Bool in
      try IncomingShareSlot.withDefaults(group: self.group, wait: wait) { defaults in
        try IncomingShareSlot.clear(Data(expected.utf8), from: defaults)
      }
    }
    let discard = { (expected: String, wait: Bool) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try IncomingShareSlot.discard(bytes) { expected in
        try IncomingShareSlot.withDefaults(group: self.group, wait: wait) { defaults in
          try IncomingShareSlot.clear(expected, from: defaults)
        }
      }
    }
    // Foreground receipt and async clear/discard wait off the JS/UI thread on a shared serial queue.
    // Synchronous entries remain for atomic account fences and older JS bundles.
    Function("readSnapshot") { () throws -> String? in try read(false) }
    AsyncFunction("readSnapshotAsync") { () throws -> String? in try read(true) }
      .runOnQueue(ioQueue)
    Function("clearSnapshot") { (expected: String) throws -> Bool in try clear(expected, false) }
    AsyncFunction("clearSnapshotAsync") { (expected: String) throws -> Bool in try clear(expected, true) }
      .runOnQueue(ioQueue)
    Function("rejectUnreadableSnapshot") { () throws -> Void in
      // Deliberately independent of self.group / App Group locks and I/O.
      try IncomingShareSlot.rejectUnreadable()
    }
    Function("discardSnapshot") { (expected: String) throws -> Bool in try discard(expected, false) }
    AsyncFunction("discardSnapshotAsync") { (expected: String) throws -> Bool in try discard(expected, true) }
      .runOnQueue(ioQueue)
    Function("getShareContainerUri") { () -> String? in
      guard let group = try? self.group,
            let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return nil }
      return url.absoluteString
    }
  }
}
