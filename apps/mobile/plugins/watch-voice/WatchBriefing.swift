#if os(watchOS)
import HealthKit
import SwiftUI

struct WatchHealthDigest: Equatable {
  var sleepMinutes: Int?
  var restingHeartRate: Int?
  var stepsYesterday: Int?

  var isEmpty: Bool { sleepMinutes == nil && restingHeartRate == nil && stepsYesterday == nil }
}

@MainActor
final class WatchBriefingModel: ObservableObject {
  enum Phase: Equatable { case unavailable, needsPermission, loading, ready, failed }

  @Published private(set) var phase: Phase = .loading
  @Published private(set) var digest = WatchHealthDigest()

  private let store = HKHealthStore()
  private var generation = 0
  private var readTypes: Set<HKObjectType> {
    [HKCategoryType(.sleepAnalysis), HKQuantityType(.restingHeartRate), HKQuantityType(.stepCount)]
  }

  func refresh() async {
    generation += 1
    let current = generation
    digest = WatchHealthDigest()
    guard HKHealthStore.isHealthDataAvailable() else {
      phase = .unavailable
      return
    }
    do {
      let status = try await store.statusForAuthorizationRequest(toShare: [], read: readTypes)
      guard current == generation, !Task.isCancelled else { return }
      guard status == .unnecessary else {
        phase = .needsPermission
        return
      }
      await load(generation: current)
    } catch {
      guard current == generation, !Task.isCancelled else { return }
      phase = .failed
    }
  }

  func requestAccess() async {
    guard phase == .needsPermission else { return }
    phase = .loading
    generation += 1
    let current = generation
    do {
      try await store.requestAuthorization(toShare: [], read: readTypes)
      guard current == generation, !Task.isCancelled else { return }
      await load(generation: current)
    } catch {
      guard current == generation, !Task.isCancelled else { return }
      phase = .failed
    }
  }

  func discard() {
    generation += 1
    digest = WatchHealthDigest()
    phase = .loading
  }

  private func load(generation current: Int) async {
    phase = .loading
    let now = Date()
    let calendar = Calendar.current
    let today = calendar.startOfDay(for: now)
    let yesterday = calendar.date(byAdding: .day, value: -1, to: today) ?? today
    let evening = calendar.date(byAdding: .hour, value: -6, to: today) ?? today
    async let sleep = sleepMinutes(from: evening, to: now)
    async let heart = restingHeartRate(from: yesterday, to: now)
    async let steps = stepCount(from: yesterday, to: today)
    let result = await WatchHealthDigest(sleepMinutes: sleep, restingHeartRate: heart, stepsYesterday: steps)
    guard current == generation, !Task.isCancelled else { return }
    digest = result
    phase = .ready
  }

  private func sleepMinutes(from start: Date, to end: Date) async -> Int? {
    let asleep = HKCategoryValueSleepAnalysis.predicateForSamples(equalTo: HKCategoryValueSleepAnalysis.allAsleepValues)
    let range = HKQuery.predicateForSamples(withStart: start, end: end)
    let query = HKSampleQueryDescriptor(
      predicates: [.categorySample(
        type: HKCategoryType(.sleepAnalysis),
        predicate: NSCompoundPredicate(andPredicateWithSubpredicates: [asleep, range])
      )],
      sortDescriptors: [SortDescriptor(\.startDate)]
    )
    guard let samples = try? await query.result(for: store) else { return nil }
    let window = DateInterval(start: start, end: end)
    let minutes = CindyWatchSleep.minutes(samples.compactMap {
      window.intersection(with: DateInterval(start: $0.startDate, end: $0.endDate))
    })
    return minutes > 0 ? minutes : nil
  }

  private func restingHeartRate(from start: Date, to end: Date) async -> Int? {
    let query = HKSampleQueryDescriptor(
      predicates: [.quantitySample(
        type: HKQuantityType(.restingHeartRate),
        predicate: HKQuery.predicateForSamples(withStart: start, end: end)
      )],
      sortDescriptors: [SortDescriptor(\.endDate, order: .reverse)],
      limit: 1
    )
    guard let sample = try? await query.result(for: store).first else { return nil }
    return Int(sample.quantity.doubleValue(for: .count().unitDivided(by: .minute())).rounded())
  }

  private func stepCount(from start: Date, to end: Date) async -> Int? {
    let query = HKStatisticsQueryDescriptor(
      predicate: .quantitySample(
        type: HKQuantityType(.stepCount),
        predicate: HKQuery.predicateForSamples(withStart: start, end: end)
      ),
      options: .cumulativeSum
    )
    guard let sum = try? await query.result(for: store)?.sumQuantity() else { return nil }
    return Int(sum.doubleValue(for: .count()).rounded())
  }
}

struct WatchBriefingView: View {
  @ObservedObject var controller: WatchVoiceController
  @StateObject private var model = WatchBriefingModel()
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    List {
      taskSection
      healthSection.privacySensitive()
    }
    .navigationTitle("watch.briefing.title")
    .task(id: scenePhase) {
      if scenePhase == .active { await model.refresh() }
      if scenePhase == .background { model.discard() }
    }
    .onDisappear { model.discard() }
  }

  private var taskSection: some View {
    Section("watch.briefing.tasks") {
      ForEach(CindyWatchTaskBucket.allCases, id: \.self) { bucket in
        let count = controller.tasks.filter { $0.bucket == bucket }.count
        LabeledContent {
          Text(count, format: .number).font(.title3.monospacedDigit())
        } label: {
          Label(bucket.titleKey, systemImage: bucket.symbol).foregroundStyle(bucket.tint)
        }
      }
    }
  }

  @ViewBuilder private var healthSection: some View {
    Section {
      switch model.phase {
      case .loading:
        ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
      case .needsPermission:
        Button { Task { await model.requestAccess() } } label: {
          Label("watch.briefing.connect", systemImage: "heart.fill")
        }
        .accessibilityIdentifier("watch.briefing.connect")
      case .unavailable:
        Text("watch.briefing.unavailable").foregroundStyle(.secondary)
      case .failed:
        Button("watch.briefing.retry") { Task { await model.refresh() } }
      case .ready:
        if model.digest.isEmpty {
          Text("watch.briefing.noData").foregroundStyle(.secondary)
        } else {
          healthRows
        }
      }
    } header: {
      Text("watch.briefing.health")
    } footer: {
      Text("watch.briefing.privacy")
    }
  }

  @ViewBuilder private var healthRows: some View {
    if let minutes = model.digest.sleepMinutes {
      LabeledContent {
        Text(Duration.seconds(minutes * 60), format: .units(allowed: [.hours, .minutes], width: .narrow))
      } label: { Label("watch.briefing.sleep", systemImage: "bed.double.fill").foregroundStyle(.cyan) }
    }
    if let rate = model.digest.restingHeartRate {
      LabeledContent {
        Text("watch.briefing.bpm \(rate)")
      } label: { Label("watch.briefing.heart", systemImage: "heart.fill").foregroundStyle(.red) }
    }
    if let steps = model.digest.stepsYesterday {
      LabeledContent {
        Text(steps, format: .number)
      } label: { Label("watch.briefing.steps", systemImage: "figure.walk").foregroundStyle(.green) }
    }
  }
}
#endif
