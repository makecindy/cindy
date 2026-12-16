#if os(watchOS)
import SwiftUI

@main
struct CindyWatchApp: App {
  @StateObject private var controller = WatchVoiceController()
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      WatchRootView(controller: controller)
        .onOpenURL { url in
          controller.handleDeepLink(url)
        }
        .onChange(of: scenePhase) { _, nextPhase in
          controller.updateWristState(
            sceneActive: nextPhase == .active,
            luminanceReduced: false
          )
        }
    }
  }
}

struct WatchRootView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var showCompanions = false
  @State private var showSettings = false

  var body: some View {
    NavigationStack {
      List {
        if !controller.approvals.isEmpty {
          Section {
            Button {
              controller.showApprovalSheet = true
            } label: {
              HStack(spacing: 8) {
                Image(systemName: "checkmark.shield.fill")
                  .foregroundStyle(.cyan)
                VStack(alignment: .leading, spacing: 2) {
                  Text(controller.approvals.count == 1 ? "Approval Needed" : "\(controller.approvals.count) Approvals")
                    .font(.headline)
                    .foregroundStyle(.cyan)
                  Text(controller.approvals.first?.title ?? "")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                }
              }
            }
          }
        }

        if controller.snapshot.phase.isLive || controller.snapshot.phase == .paused {
          Section {
            Button {
              controller.showCallScreen = true
            } label: {
              HStack(spacing: 8) {
                Image(systemName: controller.snapshot.phase == .paused ? "pause.circle.fill" : "waveform")
                  .foregroundStyle(controller.snapshot.phase == .paused ? .orange : .green)
                VStack(alignment: .leading, spacing: 2) {
                  Text(controller.activeCompanionName)
                    .font(.headline)
                  Text(controller.snapshot.phase == .paused ? "Paused · Tap to Resume" : "Active Voice Call")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
              }
            }
          }
        }

        Section {
          Button {
            controller.startCall(audioMode: controller.preferredAudioMode)
          } label: {
            Label("Talk to \(controller.activeCompanionName)", systemImage: "waveform")
              .font(.headline)
          }
          .tint(.green)
          .disabled(controller.snapshot.transportMode == .offline)

          Button {
            controller.createSession()
          } label: {
            Label(
              controller.isCreatingSession ? "Creating…" : "New Session",
              systemImage: "square.and.pencil"
            )
          }
          .disabled(controller.snapshot.transportMode == .offline || controller.isCreatingSession)
        } header: {
          Text(transportBannerTitle)
        }

        if !controller.sessions.isEmpty {
          Section("Recent Sessions") {
            ForEach(controller.sessions) { session in
              Button {
                controller.showSession(session)
              } label: {
                WatchSessionRowView(session: session)
              }
            }
          }
        }
      }
      .navigationTitle("Cindy")
      .toolbar {
        if !isLuminanceReduced {
          ToolbarItem(placement: .topBarLeading) {
            Button {
              showSettings = true
            } label: {
              Image(systemName: "gearshape")
            }
          }
          if !controller.companions.isEmpty {
            ToolbarItem(placement: .topBarTrailing) {
              Button {
                showCompanions = true
              } label: {
                Image(systemName: "person.2")
              }
            }
          }
        }
      }
      .navigationDestination(item: $controller.selectedSession) { session in
        WatchSessionDetailView(controller: controller, session: session)
      }
      .sheet(isPresented: $controller.showCallScreen) {
        WatchVoiceCallView(controller: controller)
      }
      .sheet(isPresented: $controller.showApprovalSheet) {
        WatchApprovalSheetView(controller: controller)
      }
      .sheet(isPresented: $showCompanions) {
        List(controller.companions) { buddy in
          Button {
            controller.selectCompanion(buddy.id)
            showCompanions = false
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(buddy.name).font(.headline)
              if let host = buddy.hostName {
                Text(buddy.hostOnline ? host : "\(host) · Offline")
                  .font(.caption2)
                  .foregroundStyle(.secondary)
              }
            }
          }
        }
      }
      .sheet(isPresented: $showSettings) {
        WatchSettingsView(controller: controller)
      }
    }
    .onChange(of: isLuminanceReduced) { _, dimmed in
      controller.updateWristState(sceneActive: !dimmed, luminanceReduced: dimmed)
    }
  }

  private var transportBannerTitle: String {
    switch controller.snapshot.transportMode {
    case .phoneCompanion:
      return controller.activeHostName.isEmpty ? "Connected via iPhone" : controller.activeHostName
    case .standaloneDirect:
      return "Standalone Wi-Fi / Cellular"
    case .offline:
      if controller.snapshot.phoneProximity == .awayStandalone {
        return controller.standaloneStatus.provisioned ? "Refresh Near iPhone" : "iPhone Away"
      }
      return "Open Cindy on iPhone"
    }
  }
}

struct WatchSessionRowView: View {
  let session: WatchSessionItem

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 5) {
        Circle()
          .fill(statusColor)
          .frame(width: 7, height: 7)
        Text(session.title)
          .font(.headline)
          .lineLimit(1)
        Spacer(minLength: 2)
        if session.pendingApprovalCount > 0 {
          Text("\(session.pendingApprovalCount)")
            .font(.caption2.bold())
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Color.cyan.opacity(0.25))
            .clipShape(Capsule())
        }
      }
      if !session.preview.isEmpty {
        Text(session.preview)
          .font(.caption2)
          .foregroundStyle(.secondary)
          .lineLimit(2)
      }
      if let host = session.hostName {
        Text(host)
          .font(.system(size: 10))
          .foregroundStyle(.tertiary)
          .lineLimit(1)
      }
    }
  }

  private var statusColor: Color {
    switch session.status {
    case .waitingApproval: return .cyan
    case .running: return .orange
    case .error: return .red
    case .idle: return session.unread ? .green : .secondary
    }
  }
}

struct WatchSessionDetailView: View {
  @ObservedObject var controller: WatchVoiceController
  let session: WatchSessionItem
  @State private var replyText = ""

  var body: some View {
    let detail = controller.activeSessionDetail?.sessionId == session.id
      && controller.activeSessionDetail?.deviceId == session.deviceId
      ? controller.activeSessionDetail
      : nil
    ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        Text(session.title)
          .font(.headline)
          .lineLimit(2)
        if let host = session.hostName {
          Text(host)
            .font(.caption2)
            .foregroundStyle(.secondary)
        }

        if let pending = controller.pendingApproval(deviceId: session.deviceId, sessionId: session.id) {
          WatchInlineApprovalCard(controller: controller, item: pending)
        }

        Button {
          controller.startCall(
            audioMode: controller.preferredAudioMode,
            companionId: detail?.companionId ?? session.companionId
          )
        } label: {
          Label("Voice Chat", systemImage: "waveform")
        }
        .buttonStyle(.borderedProminent)
        .tint(.green)
        .disabled(controller.snapshot.transportMode == .offline)

        TextField("Dictate reply…", text: $replyText)
          .onSubmit {
            let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            controller.sendSessionMessage(
              deviceId: session.deviceId,
              sessionId: session.id,
              text: trimmed
            )
            replyText = ""
          }

        if let messages = detail?.messages, !messages.isEmpty {
          ForEach(messages.suffix(4)) { msg in
            VStack(alignment: .leading, spacing: 2) {
              Text(msg.role == "user" ? "You" : "Cindy")
                .font(.caption2.bold())
                .foregroundStyle(msg.role == "user" ? .blue : .green)
              Text(msg.text)
                .font(.caption2)
                .foregroundStyle(.primary)
                .lineLimit(4)
            }
            .padding(6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.gray.opacity(0.18))
            .clipShape(RoundedRectangle(cornerRadius: 8))
          }
        } else if !session.preview.isEmpty {
          Text(session.preview)
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
      }
      .padding(.horizontal, 4)
    }
    .navigationTitle("Session")
    .onAppear { controller.beginSessionDetail(session) }
    .onDisappear { controller.endSessionDetail(session) }
  }
}

struct WatchVoiceCallView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var crownVolume: Double = 1.0

  var body: some View {
    VStack(spacing: 6) {
      headerView
      statusOrbView
      if !isLuminanceReduced && !controller.snapshot.lowPowerUi {
        captionPreview
      }
      if !isLuminanceReduced && controller.snapshot.phase.isLive {
        volumeBarView
      }
      if !controller.approvals.isEmpty && !isLuminanceReduced {
        Button {
          controller.showApprovalSheet = true
        } label: {
          Label("Approval Needed", systemImage: "checkmark.shield.fill")
            .font(.caption2)
        }
        .buttonStyle(.bordered)
        .tint(.cyan)
      }
      controlsView
    }
    .padding(.horizontal, 8)
    .focusable(true)
    .digitalCrownRotation(
      $crownVolume,
      from: 0.0,
      through: 1.0,
      by: 0.05,
      sensitivity: .medium,
      isContinuous: false,
      isHapticFeedbackEnabled: true
    )
    .onAppear {
      crownVolume = controller.snapshot.outputVolume
    }
    .onChange(of: crownVolume) { _, next in
      controller.setOutputVolume(next)
    }
  }

  private var headerView: some View {
    VStack(spacing: 1) {
      Text(controller.activeCompanionName)
        .font(.headline)
        .lineLimit(1)
      Text(statusText)
        .font(.caption2)
        .foregroundStyle(statusColor)
        .lineLimit(1)
    }
  }

  private var statusOrbView: some View {
    let scale = isLuminanceReduced ? 1.0 : (1.0 + min(0.22, controller.level * 0.25))
    return Circle()
      .fill(statusColor.opacity(isLuminanceReduced ? 0.3 : 0.85))
      .frame(width: 44, height: 44)
      .scaleEffect(scale)
      .overlay {
        Image(systemName: orbSymbol)
          .font(.system(size: 18, weight: .semibold))
          .foregroundStyle(.white)
      }
      .animation(isLuminanceReduced ? nil : .easeOut(duration: 0.12), value: controller.level)
      .onTapGesture {
        if controller.snapshot.phase == .speaking || controller.snapshot.phase == .preparing {
          controller.interrupt()
        } else if controller.snapshot.phase == .paused {
          controller.resumeCall()
        }
      }
  }

  private var volumeBarView: some View {
    HStack(spacing: 4) {
      Image(systemName: crownVolume <= 0.01 ? "speaker.slash.fill" : "speaker.wave.2.fill")
        .font(.system(size: 10))
        .foregroundStyle(.secondary)
      ProgressView(value: crownVolume, total: 1.0)
        .tint(.green)
        .frame(maxWidth: 72)
    }
  }

  @ViewBuilder
  private var captionPreview: some View {
    let text = !controller.liveDraft.isEmpty
      ? controller.liveDraft
      : (controller.captions.first?.text ?? "")
    if !text.isEmpty {
      Text(text)
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(2)
        .multilineTextAlignment(.center)
    }
  }

  @ViewBuilder
  private var controlsView: some View {
    if controller.snapshot.phase.isLive {
      HStack(spacing: 8) {
        Button {
          controller.toggleMute()
        } label: {
          Image(systemName: controller.snapshot.muted ? "mic.slash.fill" : "mic.fill")
        }
        .buttonStyle(.bordered)
        .tint(controller.snapshot.muted ? .orange : .gray)

        if controller.snapshot.phase == .speaking || controller.snapshot.phase == .preparing {
          Button {
            controller.interrupt()
          } label: {
            Image(systemName: "hand.raised.fill")
          }
          .buttonStyle(.bordered)
          .tint(.blue)
        }

        Button(role: .destructive) {
          controller.endCall()
        } label: {
          Image(systemName: "phone.down.fill")
        }
        .buttonStyle(.borderedProminent)
        .tint(.red)
      }
    } else if controller.snapshot.phase == .paused || controller.snapshot.canResumeAfterInterruption {
      Button {
        controller.resumeCall()
      } label: {
        Label("Resume", systemImage: "play.fill")
      }
      .buttonStyle(.borderedProminent)
      .tint(.green)
      .disabled(controller.snapshot.transportMode == .offline)
    } else {
      Button {
        controller.startCall(audioMode: controller.preferredAudioMode)
      } label: {
        Label("Talk", systemImage: "waveform")
      }
      .buttonStyle(.borderedProminent)
      .tint(.green)
      .disabled(controller.snapshot.transportMode == .offline)
    }
  }

  private var orbSymbol: String {
    switch controller.snapshot.phase {
    case .speaking: return "speaker.wave.2.fill"
    case .listening: return controller.snapshot.muted ? "mic.slash.fill" : "waveform"
    case .connecting, .thinking, .preparing, .reconnecting: return "ellipsis"
    case .paused: return "play.fill"
    case .error: return "exclamationmark.triangle.fill"
    case .idle: return "waveform"
    }
  }

  private var statusText: String {
    switch controller.snapshot.phase {
    case .idle:
      return controller.snapshot.transportMode == .standaloneDirect ? "Standalone Ready" : (controller.activeHostName.isEmpty ? "Ready" : controller.activeHostName)
    case .connecting: return "Connecting…"
    case .listening: return controller.snapshot.muted ? "Muted" : "Listening"
    case .thinking: return "Thinking…"
    case .preparing: return "Preparing…"
    case .speaking: return "Speaking · Tap to Interrupt"
    case .reconnecting: return "Reconnecting…"
    case .paused: return controller.snapshot.canResumeAfterInterruption ? "Interrupted · Tap Resume" : "Paused"
    case .error: return controller.snapshot.error?.rawValue ?? "Unavailable"
    }
  }

  private var statusColor: Color {
    switch controller.snapshot.phase {
    case .listening: return controller.snapshot.muted ? .orange : .green
    case .speaking: return .blue
    case .connecting, .thinking, .preparing, .reconnecting: return .yellow
    case .paused: return .orange
    case .error: return .red
    case .idle: return controller.snapshot.transportMode == .offline ? .orange : .secondary
    }
  }
}

struct WatchApprovalSheetView: View {
  @ObservedObject var controller: WatchVoiceController

  var body: some View {
    ScrollView {
      if let item = controller.approvals.first {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Label(item.toolName, systemImage: "checkmark.shield.fill")
              .font(.caption2.bold())
              .foregroundStyle(.cyan)
            Spacer()
            if controller.approvals.count > 1 {
              Text("1 / \(controller.approvals.count)")
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
          }
          WatchInlineApprovalCard(controller: controller, item: item)
        }
        .padding(.horizontal, 4)
      } else {
        Text("All caught up")
          .font(.headline)
          .foregroundStyle(.secondary)
      }
    }
  }
}

struct WatchInlineApprovalCard: View {
  @ObservedObject var controller: WatchVoiceController
  let item: CindyWatchApprovalCardModel

  var body: some View {
    let busy = controller.submittingApprovalIds.contains(item.requestId)
    VStack(alignment: .leading, spacing: 6) {
      Text(item.title)
        .font(.headline)
        .lineLimit(2)
      Text(item.hostName.map { "\(item.sessionTitle) · \($0)" } ?? item.sessionTitle)
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(1)
      if !item.detail.isEmpty {
        Text(item.detail)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(.primary)
          .lineLimit(4)
          .padding(6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color.gray.opacity(0.2))
          .clipShape(RoundedRectangle(cornerRadius: 8))
      }
      if let risk = item.riskSummary, !risk.isEmpty {
        Label(risk, systemImage: "exclamationmark.triangle.fill")
          .font(.caption2)
          .foregroundStyle(.orange)
      }

      Button {
        controller.resolveApproval(requestId: item.requestId, decision: .allowOnce)
      } label: {
        Text(busy ? "Submitting…" : "Allow Once")
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
      .tint(.green)
      .disabled(busy)

      if item.canAlwaysAllow && item.riskSummary == nil {
        Button {
          controller.resolveApproval(requestId: item.requestId, decision: .alwaysAllow)
        } label: {
          Text("Always Allow")
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.bordered)
        .tint(.blue)
        .disabled(busy)
      }

      Button(role: .destructive) {
        controller.resolveApproval(requestId: item.requestId, decision: .deny)
      } label: {
        Text("Deny")
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(.bordered)
      .tint(.red)
      .disabled(busy)
    }
  }
}

struct WatchSettingsView: View {
  @ObservedObject var controller: WatchVoiceController
  private let speeds: [Double] = [0.75, 1.0, 1.15, 1.25, 1.5]

  var body: some View {
    List {
      Section("Connection") {
        LabeledContent("Link", value: transportLabel)
        LabeledContent("Host", value: controller.activeHostName.isEmpty ? "None" : controller.activeHostName)
        LabeledContent("Standalone Auth", value: standaloneAuthLabel)
        Button("Refresh Connection") {
          controller.refreshAll()
        }
      }

      Section("Audio Output") {
        Picker("Default Audio", selection: $controller.preferredAudioMode) {
          Text("Watch").tag(CindyWatchAudioMode.watchAudio)
          Text("iPhone").tag(CindyWatchAudioMode.phoneAudio)
        }
      }

      Section("Voice & Model") {
        if controller.isLoadingSettings {
          ProgressView("Loading…")
        } else if let settings = controller.voiceSettings, !settings.models.isEmpty {
          let activeSelection = settings.selection ?? settings.resolvedDefault
          ForEach(settings.models) { model in
            let isSelected = activeSelection?.modelId == model.id && activeSelection?.providerId == model.providerId
            Button {
              let nextVoice = model.voices.first?.id ?? activeSelection?.voice ?? "marin"
              controller.updateVoiceSettings(
                WatchVoiceSelectionModel(
                  providerId: model.providerId,
                  agent: model.agent,
                  modelId: model.id,
                  voice: nextVoice,
                  protocolName: model.protocolName,
                  speed: model.protocolName == "openai-realtime" ? (activeSelection?.speed ?? 1.0) : nil
                )
              )
            } label: {
              HStack {
                VStack(alignment: .leading) {
                  Text(model.name).font(.caption)
                  Text(model.providerName).font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                if isSelected { Image(systemName: "checkmark").foregroundStyle(.green) }
              }
            }
          }

          if let active = activeSelection,
             let currentModel = settings.models.first(where: { $0.id == active.modelId && $0.providerId == active.providerId }) {
            if !currentModel.voices.isEmpty {
              ForEach(currentModel.voices.prefix(8)) { voice in
                Button {
                  controller.updateVoiceSettings(
                    WatchVoiceSelectionModel(
                      providerId: active.providerId,
                      agent: active.agent,
                      modelId: active.modelId,
                      voice: voice.id,
                      protocolName: active.protocolName,
                      speed: active.speed
                    )
                  )
                } label: {
                  HStack {
                    Text(voice.name).font(.caption)
                    Spacer()
                    if active.voice == voice.id { Image(systemName: "checkmark").foregroundStyle(.green) }
                  }
                }
              }
            }

            if active.protocolName == "openai-realtime" {
              ForEach(speeds, id: \.self) { speed in
                Button {
                  controller.updateVoiceSettings(
                    WatchVoiceSelectionModel(
                      providerId: active.providerId,
                      agent: active.agent,
                      modelId: active.modelId,
                      voice: active.voice,
                      protocolName: active.protocolName,
                      speed: speed
                    )
                  )
                } label: {
                  HStack {
                    Text(String(format: "Speed %.2gx", speed)).font(.caption)
                    Spacer()
                    if abs((active.speed ?? 1.0) - speed) < 0.01 {
                      Image(systemName: "checkmark").foregroundStyle(.green)
                    }
                  }
                }
              }
            }
          }
        } else {
          Button("Load Voice Settings") {
            controller.loadVoiceSettings()
          }
        }
      }
    }
    .navigationTitle("Settings")
    .onAppear {
      if controller.voiceSettings == nil {
        controller.loadVoiceSettings()
      }
    }
  }

  private var transportLabel: String {
    switch controller.snapshot.transportMode {
    case .phoneCompanion: return "iPhone Nearby"
    case .standaloneDirect: return "Standalone Wi-Fi/Cell"
    case .offline: return "Offline"
    }
  }

  private var standaloneAuthLabel: String {
    if controller.standaloneStatus.valid { return "Ready" }
    if controller.standaloneStatus.provisioned { return "Expired" }
    return "Bring iPhone Near"
  }
}
#endif
