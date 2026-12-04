import ExpoModulesCore
import UIKit
import QuartzCore
import Darwin

private final class FrameSampler: NSObject {
  var link: CADisplayLink?
  var frames = 0
  var maximum = 0.0
  var previous: CFTimeInterval?
  @objc func frame(_ link: CADisplayLink) {
    if let previous = previous { maximum = max(maximum, (link.timestamp - previous) * 1000) }
    previous = link.timestamp
    frames += 1
  }
  func start() {
    guard link == nil else { return }
    previous = nil
    frames = 0; maximum = 0
    link = CADisplayLink(target: self, selector: #selector(frame(_:)))
    link?.add(to: .main, forMode: .common)
  }
  func stop() { link?.invalidate(); link = nil; previous = nil }
}
public final class CindyPerformanceObservationModule: Module {
  private let frames = FrameSampler()
  private let instance = UUID().uuidString
  private var warnings = 0
  private var warningObserver: NSObjectProtocol?
  public func definition() -> ModuleDefinition {
    Name("CindyPerformanceObservation")
    Function("start") {
      DispatchQueue.main.async {
        self.frames.start()
        if self.warningObserver == nil {
          self.warningObserver = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in self.warnings += 1 }
        }
      }
    }
    Function("stop") {
      DispatchQueue.main.async {
        self.frames.stop()
        if let token = self.warningObserver { NotificationCenter.default.removeObserver(token) }
        self.warningObserver = nil
      }
    }
    AsyncFunction("snapshot") { () -> [String: Any] in
      var result: [String: Any] = ["processInstanceId": self.instance, "buildId": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown", "frames": self.frames.frames,
        "maxFrameIntervalMs": self.frames.maximum, "refreshHz": UIScreen.main.maximumFramesPerSecond, "memoryWarnings": self.warnings]
      self.frames.frames = 0; self.frames.maximum = 0
      var info = mach_task_basic_info()
      var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size / MemoryLayout<natural_t>.size)
      let status = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count) }
      }
      if status == KERN_SUCCESS { result["residentBytes"] = info.resident_size }
      var list: thread_act_array_t?
      var threadCount: mach_msg_type_number_t = 0
      if task_threads(mach_task_self_, &list, &threadCount) == KERN_SUCCESS, let list = list {
        result["threads"] = threadCount
        for i in 0..<Int(threadCount) { mach_port_deallocate(mach_task_self_, list[i]) }
        vm_deallocate(mach_task_self_, vm_address_t(UInt(bitPattern: list)), vm_size_t(Int(threadCount) * MemoryLayout<thread_t>.size))
      }
      // iOS has no public synchronous jetsam/exit-reason API; absence stays explicit in JS.
      return result
    }.runOnQueue(.main)
    OnDestroy { DispatchQueue.main.async { self.frames.stop(); if let token = self.warningObserver { NotificationCenter.default.removeObserver(token) }; self.warningObserver = nil } }
  }
}
