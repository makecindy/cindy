#if os(watchOS)
import SwiftUI
import WatchKit

extension View {
  @ViewBuilder
  func watchPrimaryGesture(_ enabled: Bool = true) -> some View {
    if #available(watchOS 11.0, *) {
      handGestureShortcut(.primaryAction, isEnabled: enabled)
    } else {
      self
    }
  }
}

extension CindyWatchTaskBucket {
  var titleKey: LocalizedStringKey {
    switch self {
    case .needsYou: return "watch.tasks.needsYou"
    case .running: return "watch.tasks.running"
    case .done: return "watch.tasks.done"
    }
  }

  var symbol: String {
    switch self {
    case .needsYou: return "exclamationmark.bubble.fill"
    case .running: return "circle.dotted"
    case .done: return "checkmark.circle.fill"
    }
  }

  var tint: Color {
    switch self {
    case .needsYou: return .orange
    case .running: return .blue
    case .done: return .green
    }
  }
}

struct WatchTaskHomeView: View {
  @ObservedObject var controller: WatchVoiceController
  @State private var showDevices = false
  @State private var showSettings = false
  @State private var showBriefing = false

  var body: some View {
    NavigationStack {
      List {
        dispatchSection
        attentionSection
        callSection
        taskSections
        moreSection
      }
      .navigationTitle("Cindy")
      .navigationDestination(item: $controller.selectedSession) { session in
        WatchTaskDetailView(controller: controller, session: session)
      }
      .sheet(isPresented: $controller.showDispatch) { WatchDispatchView(controller: controller) }
      .sheet(isPresented: $controller.showCallScreen) { WatchVoiceCallView(controller: controller) }
      .sheet(isPresented: $controller.showApprovalSheet) { WatchApprovalListView(controller: controller) }
      .sheet(isPresented: $showDevices) { WatchDevicesView(controller: controller) }
      .sheet(isPresented: $showSettings) { NavigationStack { WatchSettingsView(controller: controller) } }
      .sheet(isPresented: $showBriefing) { NavigationStack { WatchBriefingView(controller: controller) } }
    }
  }

  private var dispatchSection: some View {
    Section {
      Button { controller.beginDispatch() } label: {
        Label("watch.dispatch.title", systemImage: "mic.fill").font(.headline)
      }
      .listItemTint(.accentColor)
      .watchPrimaryGesture()
      .accessibilityIdentifier("watch.dispatch")
    } footer: {
      connectionFooter
    }
  }

  @ViewBuilder private var connectionFooter: some View {
    if controller.snapshot.transportMode == .offline, controller.isConnectingStandalone {
      ProgressView().controlSize(.small)
    } else if controller.snapshot.transportMode == .offline {
      Label("watch.connection.offline", systemImage: "iphone.slash")
    } else if let host = controller.dispatchHost, !host.online {
      Label("watch.connection.hostOffline \(host.name)", systemImage: "desktopcomputer.trianglebadge.exclamationmark")
    }
  }

  @ViewBuilder private var attentionSection: some View {
    let count = controller.approvals.count + controller.questions.count
    if count > 0 {
      Section {
        Button { controller.showApprovalSheet = true } label: {
          Label {
            VStack(alignment: .leading, spacing: 2) {
              Text("watch.attention.count \(count)").font(.headline)
              Text(controller.approvals.first?.sessionTitle ?? controller.questions.first?.sessionTitle ?? "")
                .font(.footnote).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
            }
          } icon: {
            Image(systemName: "checkmark.shield.fill").foregroundStyle(.orange)
          }
        }
        .accessibilityIdentifier("watch.attention")
      }
    }
  }

  @ViewBuilder private var callSection: some View {
    if controller.snapshot.phase.isLive || controller.snapshot.phase == .paused {
      Section {
        Button { controller.showCallScreen = true } label: {
          Label("watch.call.return", systemImage: "waveform").foregroundStyle(.green)
        }
      }
    }
  }

  @ViewBuilder private var taskSections: some View {
    let groups = controller.taskGroups
    if groups.isEmpty {
      Section {
        VStack(alignment: .leading, spacing: 4) {
          Text("watch.tasks.emptyTitle").font(.headline)
          Text("watch.tasks.emptyDetail").font(.footnote).foregroundStyle(.secondary)
        }
        .listRowBackground(Color.clear)
      }
    }
    ForEach(groups) { group in
      Section {
        ForEach(group.tasks) { task in
          Button { controller.showTask(task) } label: { WatchTaskRow(task: task) }
            .accessibilityIdentifier("watch.task.\(task.sessionId)")
        }
      } header: {
        Text(group.bucket.titleKey)
      }
    }
  }

  private var moreSection: some View {
    Section {
      Button { showBriefing = true } label: { Label("watch.briefing.title", systemImage: "sun.horizon.fill") }
        .accessibilityIdentifier("watch.briefing")
      Button { controller.startCall(audioMode: controller.preferredAudioMode) } label: {
        Label("watch.call.start", systemImage: "waveform")
      }
      .disabled(controller.snapshot.transportMode == .offline)
      Button { showDevices = true } label: { Label("watch.devices.title", systemImage: "desktopcomputer") }
        .accessibilityIdentifier("watch.devices")
      Button { showSettings = true } label: { Label("watch.settings.title", systemImage: "gearshape") }
    }
  }
}

struct WatchTaskRow: View {
  let task: CindyWatchTaskRecord

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Image(systemName: task.status == "error" ? "exclamationmark.triangle.fill" : task.bucket.symbol)
          .font(.footnote)
          .foregroundStyle(task.status == "error" ? Color.red : task.bucket.tint)
          .accessibilityHidden(true)
        Text(task.title).font(.headline).lineLimit(2).privacySensitive()
      }
      if !task.conclusion.isEmpty {
        Text(task.conclusion).font(.footnote).foregroundStyle(.secondary).lineLimit(2).privacySensitive()
      }
    }
    .padding(.vertical, 2)
    .accessibilityElement(children: .combine)
    .accessibilityValue(Text(task.bucket.titleKey))
  }
}

struct WatchTaskDetailView: View {
  @ObservedObject var controller: WatchVoiceController
  @StateObject private var reader = WatchResultReader.shared
  let session: WatchSessionItem

  private var conclusion: String {
    let detail = controller.activeSessionDetail
    if detail?.sessionId == session.id, detail?.deviceId == session.deviceId,
       let last = detail?.messages.last(where: { $0.role == "assistant" }) {
      let text = CindyWatchConclusion.condense(last.text)
      if !text.isEmpty { return text }
    }
    return session.record.conclusion
  }

  private var liveBucket: CindyWatchTaskBucket {
    controller.tasks.first { $0.id == session.record.id }?.bucket ?? session.record.bucket
  }

  var body: some View {
    List {
      Section {
        VStack(alignment: .leading, spacing: 6) {
          Label(liveBucket.titleKey, systemImage: liveBucket.symbol)
            .font(.footnote.weight(.semibold)).foregroundStyle(liveBucket.tint)
          Text(session.title).font(.headline).privacySensitive()
          if conclusion.isEmpty {
            Text("watch.detail.noConclusion").font(.body).foregroundStyle(.secondary)
          } else {
            Text(conclusion).font(.body).privacySensitive().accessibilityIdentifier("watch.conclusion")
          }
        }
        .listRowBackground(Color.clear)
      }
      if let approval = controller.pendingApproval(deviceId: session.deviceId, sessionId: session.id) {
        Section { WatchApprovalCard(controller: controller, item: approval) }
      }
      ForEach(controller.questions.filter { $0.sessionId == session.id && $0.deviceId == session.deviceId }) { item in
        Section { WatchQuestionCard(controller: controller, item: item) }
      }
      Section {
        if liveBucket == .running {
          Button(role: .destructive) {
            controller.stopTask(deviceId: session.deviceId, sessionId: session.id)
            WKInterfaceDevice.current().play(.click)
          } label: {
            Label("watch.reply.stop", systemImage: "stop.fill")
          }
          .accessibilityIdentifier("watch.reply.stop")
        }
        ForEach(CindyWatchQuickReply.allCases) { reply in
          Button(NSLocalizedString(reply.rawValue, comment: "")) {
            send(NSLocalizedString(reply.rawValue, comment: ""))
          }
        }
        TextFieldLink(prompt: Text("watch.detail.dictatePrompt")) {
          Label("watch.detail.dictate", systemImage: "mic.fill")
        } onSubmit: { send($0) }
      } header: {
        Text("watch.detail.reply")
      } footer: {
        replyFooter
      }
      .disabled(controller.snapshot.transportMode == .offline || isSending)
      Section {
        if !conclusion.isEmpty {
          Button {
            reader.toggle("\(session.title). \(conclusion)", callIsLive: controller.snapshot.phase.isLive)
          } label: {
            Label(
              reader.isSpeaking ? "watch.read.stop" : "watch.read.start",
              systemImage: reader.isSpeaking ? "stop.fill" : "airpods"
            )
          }
          if reader.failed {
            Text("watch.read.needsHeadphones").font(.footnote).foregroundStyle(.secondary)
          }
        }
        Button { controller.openOnPhone(deviceId: session.deviceId, sessionId: session.id) } label: {
          Label("watch.detail.openPhone", systemImage: "iphone")
        }
        if controller.showHandoffHint {
          Text("watch.detail.handoffHint").font(.footnote).foregroundStyle(.secondary)
        }
      }
    }
    .navigationTitle("watch.detail.title")
    .onAppear { controller.beginSessionDetail(session) }
    .onDisappear {
      controller.showHandoffHint = false
      controller.endSessionDetail(session)
      reader.stop()
    }
    .userActivity("app.cindy.task", element: session.record.id) { _, activity in
      activity.title = session.title
      activity.isEligibleForHandoff = true
      activity.isEligibleForSearch = false
      activity.userInfo = ["sessionId": session.id, "deviceId": session.deviceId]
      activity.requiredUserInfoKeys = ["sessionId", "deviceId"]
    }
  }

  private var reply: WatchReplyStatus? {
    controller.replyStatus.flatMap { $0.sessionId == session.id ? $0 : nil }
  }

  private var isSending: Bool { reply?.outcome == .sending }

  @ViewBuilder private var replyFooter: some View {
    switch reply?.outcome {
    case .sending:
      ProgressView().controlSize(.small)
    case .done:
      Label(reply?.isStop == true ? "watch.reply.stopped" : "watch.reply.sent", systemImage: "checkmark.circle.fill")
        .foregroundStyle(.green)
    case .failed:
      Label("watch.reply.failed", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
    case nil:
      EmptyView()
    }
  }

  private func send(_ text: String) {
    controller.sendSessionMessage(deviceId: session.deviceId, sessionId: session.id, text: text)
    WKInterfaceDevice.current().play(.click)
  }
}

struct WatchDispatchView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dismiss) private var dismiss

  private let phrases = ["watch.phrase.summary", "watch.phrase.progress", "watch.phrase.agenda"]

  var body: some View {
    NavigationStack {
      Group {
        switch controller.dispatchState {
        case .sent: sentView
        default: controller.dispatchDraft.isEmpty ? AnyView(composeView) : AnyView(confirmView)
        }
      }
      .animation(reduceMotion ? nil : .snappy, value: controller.dispatchState)
      .navigationTitle("watch.dispatch.title")
    }
  }

  private var composeView: some View {
    List {
      TextFieldLink(prompt: Text("watch.dispatch.prompt")) {
        Label("watch.dispatch.speak", systemImage: "mic.fill").font(.headline)
      } onSubmit: { controller.dispatchDraft = $0 }
      .listItemTint(.accentColor)
      .accessibilityIdentifier("watch.dispatch.speak")
      Section("watch.dispatch.phrases") {
        ForEach(phrases, id: \.self) { key in
          Button(NSLocalizedString(key, comment: "")) {
            controller.dispatchDraft = NSLocalizedString(key, comment: "")
          }
          .accessibilityIdentifier(key)
        }
      }
    }
  }

  private var confirmView: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 10) {
        Text(controller.dispatchDraft).font(.title3.weight(.medium))
          .frame(maxWidth: .infinity, alignment: .leading)
        if let host = controller.dispatchHost {
          Label("watch.dispatch.target \(host.name)", systemImage: "desktopcomputer")
            .font(.footnote).foregroundStyle(.secondary)
        }
        if case .failed(let reason) = controller.dispatchState {
          Label(LocalizedStringKey(reason), systemImage: "exclamationmark.triangle.fill")
            .font(.footnote).foregroundStyle(.orange)
        }
        Button { controller.confirmDispatch() } label: {
          if controller.dispatchState == .sending {
            ProgressView().frame(maxWidth: .infinity)
          } else {
            Label("watch.dispatch.send", systemImage: "arrow.up").frame(maxWidth: .infinity)
          }
        }
        .buttonStyle(.borderedProminent)
        .disabled(controller.dispatchState == .sending)
        .watchPrimaryGesture(controller.dispatchState != .sending)
        .accessibilityIdentifier("watch.dispatch.send")
        Button { controller.beginDispatch() } label: {
          Text("watch.dispatch.redo").frame(maxWidth: .infinity)
        }
        .disabled(controller.dispatchState == .sending)
      }
    }
  }

  private var sentView: some View {
    VStack(spacing: 8) {
      Image(systemName: "checkmark.circle.fill").font(.system(size: 44)).foregroundStyle(.green)
        .accessibilityHidden(true)
      Text("watch.dispatch.sent").font(.headline).accessibilityIdentifier("watch.dispatch.sent")
      Text("watch.dispatch.sentDetail").font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
    }
    .task {
      try? await Task.sleep(for: .seconds(2))
      if controller.dispatchState == .sent { dismiss() }
    }
  }
}

struct WatchApprovalListView: View {
  @ObservedObject var controller: WatchVoiceController

  var body: some View {
    NavigationStack {
      List {
        ForEach(controller.approvals) { item in Section { WatchApprovalCard(controller: controller, item: item) } }
        ForEach(controller.questions) { item in Section { WatchQuestionCard(controller: controller, item: item) } }
        if controller.approvals.isEmpty && controller.questions.isEmpty {
          Label("watch.attention.empty", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            .listRowBackground(Color.clear)
        }
      }
      .navigationTitle("watch.tasks.needsYou")
    }
  }
}

struct WatchApprovalCard: View {
  @ObservedObject var controller: WatchVoiceController
  let item: CindyWatchApprovalCardModel

  var body: some View {
    let busy = controller.submittingApprovalIds.contains(item.requestId)
    VStack(alignment: .leading, spacing: 4) {
      Text(item.title).font(.headline)
      Text(item.sessionTitle).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
      if item.requiresPhone {
        Label("watch.approval.usePhone", systemImage: "iphone.and.arrow.forward")
          .font(.footnote).foregroundStyle(.orange)
          .accessibilityIdentifier("watch.approval.usePhone")
      } else {
        Text(item.detail).font(.footnote)
      }
    }
    .privacySensitive()
    .listRowBackground(Color.clear)
    if item.requiresPhone {
      Button { controller.openOnPhone(deviceId: item.deviceId, sessionId: item.sessionId) } label: {
        Label("watch.detail.openPhone", systemImage: "iphone")
      }
    } else {
      Button { controller.resolveApproval(requestId: item.requestId, decision: .allowOnce) } label: {
        Label("watch.approval.allow", systemImage: "checkmark").foregroundStyle(.green)
      }
      .disabled(busy)
      .watchPrimaryGesture(!busy && controller.approvals.first?.requestId == item.requestId)
      .accessibilityIdentifier("watch.approval.allow")
    }
    Button(role: .destructive) {
      controller.resolveApproval(requestId: item.requestId, decision: .deny)
    } label: {
      Label("watch.approval.deny", systemImage: "xmark")
    }
    .disabled(busy)
    .accessibilityIdentifier("watch.approval.deny")
  }
}

struct WatchQuestionCard: View {
  @ObservedObject var controller: WatchVoiceController
  let item: WatchQuestionItem

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(item.question).font(.headline)
      Text(item.sessionTitle).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
    }
    .privacySensitive()
    .listRowBackground(Color.clear)
    if item.requiresPhone {
      Button { controller.openOnPhone(deviceId: item.deviceId, sessionId: item.sessionId) } label: {
        Label("watch.question.usePhone", systemImage: "iphone")
      }
    } else {
      ForEach(item.options, id: \.self) { option in
        Button(option) { controller.answerQuestion(item, option: option) }
          .disabled(controller.submittingQuestionIds.contains(item.id))
      }
    }
  }
}

struct WatchDevicesView: View {
  @ObservedObject var controller: WatchVoiceController

  var body: some View {
    NavigationStack {
      List {
        if controller.hosts.isEmpty {
          Text("watch.devices.empty").foregroundStyle(.secondary).listRowBackground(Color.clear)
        }
        ForEach(controller.hosts) { host in
          Button { controller.preferredHostId = host.id } label: {
            HStack {
              VStack(alignment: .leading, spacing: 2) {
                Text(host.name).font(.headline).lineLimit(1)
                Label(
                  host.online ? "watch.devices.online" : "watch.devices.offline",
                  systemImage: host.online ? "circle.fill" : "moon.fill"
                )
                .font(.footnote).foregroundStyle(host.online ? Color.green : Color.secondary)
              }
              Spacer(minLength: 4)
              if controller.dispatchHost?.id == host.id {
                Image(systemName: "checkmark").foregroundStyle(.tint)
              }
            }
          }
          .accessibilityAddTraits(controller.dispatchHost?.id == host.id ? .isSelected : [])
          if !host.online && host.canWake {
            Button { controller.wakeHost(host) } label: {
              if controller.wakingHostIds.contains(host.id) {
                HStack { ProgressView().frame(width: 20); Text("watch.devices.waking") }
              } else {
                Label("watch.devices.wake", systemImage: "power")
              }
            }
            .disabled(controller.wakingHostIds.contains(host.id))
          }
        }
      }
      .navigationTitle("watch.devices.title")
    }
  }
}
#endif
