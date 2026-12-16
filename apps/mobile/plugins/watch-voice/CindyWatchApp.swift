#if os(watchOS)
import SwiftUI

@main
struct CindyWatchApp: App {
  @StateObject private var controller = WatchVoiceController.shared
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    CindyWatchTaskNotificationScenes()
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
          if nextPhase == .active { controller.sceneBecameActive() }
          if nextPhase == .background { controller.sceneMovedToBackground() }
        }
    }
  }
}

struct WatchRootView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced

  var body: some View {
    WatchTaskHomeView(controller: controller)
      .onChange(of: isLuminanceReduced) { _, dimmed in
        controller.updateWristState(sceneActive: !dimmed, luminanceReduced: dimmed)
      }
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
          Label("watch.attention.count \(controller.approvals.count)", systemImage: "checkmark.shield.fill")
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
        .accessibilityLabel(controller.snapshot.muted ? "watch.call.unmute" : "watch.call.mute")
        .buttonStyle(.bordered)
        .tint(controller.snapshot.muted ? .orange : .gray)

        if controller.snapshot.phase == .speaking || controller.snapshot.phase == .preparing {
          Button {
            controller.interrupt()
          } label: {
            Image(systemName: "hand.raised.fill")
          }
          .accessibilityLabel("watch.call.interrupt")
          .buttonStyle(.bordered)
          .tint(.blue)
        }

        Button(role: .destructive) {
          controller.endCall()
        } label: {
          Image(systemName: "phone.down.fill")
        }
        .accessibilityLabel("watch.call.end")
        .buttonStyle(.borderedProminent)
        .tint(.red)
      }
    } else if controller.snapshot.phase == .paused || controller.snapshot.canResumeAfterInterruption {
      Button {
        controller.resumeCall()
      } label: {
        Label("watch.call.resume", systemImage: "play.fill")
      }
      .buttonStyle(.borderedProminent)
      .tint(.green)
      .disabled(controller.snapshot.transportMode == .offline)
    } else {
      Button {
        controller.startCall(audioMode: controller.preferredAudioMode)
      } label: {
        Label("watch.call.start", systemImage: "waveform")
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

  private var statusText: LocalizedStringKey {
    switch controller.snapshot.phase {
    case .idle: return "watch.call.ready"
    case .connecting, .preparing: return "watch.call.connecting"
    case .listening: return controller.snapshot.muted ? "watch.call.muted" : "watch.call.listening"
    case .thinking: return "watch.call.thinking"
    case .speaking: return "watch.call.speaking"
    case .reconnecting: return "watch.call.reconnecting"
    case .paused: return "watch.call.paused"
    case .error: return "watch.call.unavailable"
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

struct WatchSettingsView: View {
  @ObservedObject var controller: WatchVoiceController
  private let speeds: [Double] = [0.75, 1.0, 1.15, 1.25, 1.5]

  var body: some View {
    List {
      Section("watch.settings.connection") {
        LabeledContent("watch.settings.link") { Text(transportLabel) }
        LabeledContent("watch.settings.host", value: controller.activeHostName.isEmpty ? "—" : controller.activeHostName)
        LabeledContent("watch.settings.standalone") { Text(standaloneAuthLabel) }
        Button("watch.settings.refresh") {
          controller.refreshAll()
        }
      }

      Section("watch.settings.audio") {
        Picker("watch.settings.audio", selection: $controller.preferredAudioMode) {
          Text("watch.settings.watch").tag(CindyWatchAudioMode.watchAudio)
          Text("iPhone").tag(CindyWatchAudioMode.phoneAudio)
        }
      }

      Section("watch.settings.voice") {
        if controller.isLoadingSettings {
          ProgressView("watch.settings.loading")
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
                    Text("watch.settings.speed \(String(format: "%.2f×", speed))").font(.caption)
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
          Button("watch.settings.load") {
            controller.loadVoiceSettings()
          }
        }
      }
    }
    .navigationTitle("watch.settings.title")
    .onAppear {
      if controller.voiceSettings == nil {
        controller.loadVoiceSettings()
      }
    }
  }

  private var transportLabel: LocalizedStringKey {
    switch controller.snapshot.transportMode {
    case .phoneCompanion: return "watch.settings.viaPhone"
    case .standaloneDirect: return "watch.settings.direct"
    case .offline: return "watch.settings.offline"
    }
  }

  private var standaloneAuthLabel: LocalizedStringKey {
    controller.standaloneStatus.valid ? "watch.settings.ready" : "watch.settings.expired"
  }
}
#endif
