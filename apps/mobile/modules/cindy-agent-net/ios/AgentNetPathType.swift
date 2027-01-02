import Network

enum AgentNetPathType {
  static func current(_ path: NWPath) -> String? {
    guard path.status == .satisfied else { return nil }
    let types: [(NWInterface.InterfaceType, String)] = [
      (.wifi, "WIFI"), (.cellular, "CELLULAR"), (.wiredEthernet, "ETHERNET")
    ]
    let matches = types.filter { path.usesInterfaceType($0.0) }
    return matches.count == 1 ? matches[0].1 : nil
  }
}
