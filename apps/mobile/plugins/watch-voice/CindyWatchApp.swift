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
  @Environment(\.scenePhase) private var scenePhase

  private var silencesReading: Bool { isLuminanceReduced || scenePhase == .background }

  var body: some View {
    WatchTaskHomeView(controller: controller)
      .onChange(of: silencesReading) { _, silenced in
        if silenced { WatchResultReader.shared.stop() }
      }
      .onChange(of: isLuminanceReduced) { _, dimmed in
        controller.updateWristState(sceneActive: !dimmed, luminanceReduced: dimmed)
      }
  }
}

struct WatchVoiceCallView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var crownVolume: Double = 1.0

  private var phase: CindyWatchVoicePhase { controller.snapshot.phase }
  private var isSpeaking: Bool { phase == .speaking || phase == .preparing }
  private var isCalm: Bool { reduceMotion || isLuminanceReduced || controller.snapshot.lowPowerUi }

  private var caption: String {
    controller.liveDraft.isEmpty ? controller.captions.first?.text ?? "" : controller.liveDraft
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 6) {
        statusOrbView
        Text(statusText)
          .font(.footnote.weight(.medium))
          .foregroundStyle(statusColor)
          .lineLimit(2)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        if !isLuminanceReduced { detailView }
        controlsView
      }
      .scenePadding(.horizontal)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .navigationTitle(controller.activeCompanionName)
      .navigationBarTitleDisplayMode(.inline)
    }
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
    .digitalCrownAccessory {
      Image(systemName: crownVolume <= 0.01 ? "speaker.slash.fill" : "speaker.wave.2.fill")
        .font(.caption2)
        .accessibilityHidden(true)
    }
    .digitalCrownAccessory(phase.isLive && !isLuminanceReduced ? .automatic : .hidden)
    .onAppear {
      crownVolume = controller.snapshot.outputVolume
    }
    .onChange(of: crownVolume) { _, next in
      controller.setOutputVolume(next)
    }
  }

  private var statusOrbView: some View {
    Circle()
      .fill(statusColor.opacity(isLuminanceReduced ? 0.12 : 0.24))
      .scaleEffect(isCalm ? 1 : 1 + min(0.12, controller.level * 0.14))
      .overlay {
        Image(systemName: orbSymbol)
          .font(.title2.weight(.semibold))
          .foregroundStyle(statusColor)
          .contentTransition(isCalm ? .identity : .symbolEffect(.replace))
          .symbolEffect(.variableColor.iterative, isActive: !isCalm && isWorking)
      }
      .aspectRatio(1, contentMode: .fit)
      .frame(minHeight: 28, maxHeight: 76)
      .animation(isCalm ? nil : .easeOut(duration: 0.12), value: controller.level)
      .contentShape(Circle())
      .onTapGesture {
        if isSpeaking {
          controller.interrupt()
        } else if phase == .paused {
          controller.resumeCall()
        }
      }
      .accessibilityHidden(true)
  }

  private var isWorking: Bool {
    switch phase {
    case .connecting, .thinking, .preparing, .reconnecting: return true
    case .idle, .listening, .speaking, .paused, .error: return false
    }
  }

  @ViewBuilder
  private var detailView: some View {
    if !controller.approvals.isEmpty {
      Button {
        controller.showApprovalSheet = true
      } label: {
        Label("watch.attention.count \(controller.approvals.count)", systemImage: "checkmark.shield.fill")
          .font(.footnote.weight(.medium))
          .foregroundStyle(.orange)
          .lineLimit(1)
          .minimumScaleFactor(0.8)
      }
      .buttonStyle(.plain)
      .frame(maxWidth: .infinity, minHeight: 34)
      .contentShape(Rectangle())
    } else if !caption.isEmpty && !controller.snapshot.lowPowerUi {
      Text(caption)
        .font(.footnote)
        .foregroundStyle(.secondary)
        .lineLimit(2)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .privacySensitive()
    }
  }

  @ViewBuilder
  private var controlsView: some View {
    if phase.isLive {
      HStack(spacing: 6) {
        Button {
          controller.toggleMute()
        } label: {
          Image(systemName: controller.snapshot.muted ? "mic.slash.fill" : "mic.fill")
        }
        .accessibilityLabel(controller.snapshot.muted ? "watch.call.unmute" : "watch.call.mute")
        .buttonStyle(.bordered)
        .tint(controller.snapshot.muted ? .orange : nil)

        if isSpeaking {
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
      .font(.title3)
    } else if phase == .paused || controller.snapshot.canResumeAfterInterruption {
      startButton("watch.call.resume", systemImage: "play.fill") { controller.resumeCall() }
    } else {
      startButton("watch.call.start", systemImage: "waveform") {
        controller.startCall(audioMode: controller.preferredAudioMode)
      }
    }
  }

  private func startButton(
    _ title: LocalizedStringKey,
    systemImage: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Label(title, systemImage: systemImage)
        .font(.headline)
        .foregroundStyle(.black)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
    .buttonStyle(.borderedProminent)
    .tint(.green)
    .disabled(controller.snapshot.transportMode == .offline)
  }

  private var orbSymbol: String {
    switch phase {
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
        settingsValue("watch.settings.link") { Text(transportLabel) }
        settingsValue("watch.settings.host") {
          Text(controller.activeHostName.isEmpty ? "—" : controller.activeHostName).privacySensitive()
        }
        settingsValue("watch.settings.standalone") { Text(standaloneAuthLabel) }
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
              settingsChoice(isSelected) {
                VStack(alignment: .leading, spacing: 1) {
                  Text(model.name)
                  Text(model.providerName).font(.footnote).foregroundStyle(.secondary)
                }
              }
            }
            .accessibilityAddTraits(isSelected ? .isSelected : [])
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
                  settingsChoice(active.voice == voice.id) { Text(voice.name) }
                }
                .accessibilityAddTraits(active.voice == voice.id ? .isSelected : [])
              }
            }

            if active.protocolName == "openai-realtime" {
              ForEach(speeds, id: \.self) { speed in
                let isSelected = abs((active.speed ?? 1.0) - speed) < 0.01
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
                  settingsChoice(isSelected) {
                    Text("watch.settings.speed \(String(format: "%.2f×", speed))")
                  }
                }
                .accessibilityAddTraits(isSelected ? .isSelected : [])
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

  private func settingsValue(_ title: LocalizedStringKey, @ViewBuilder value: () -> some View) -> some View {
    let content = value().foregroundStyle(.secondary)
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        Text(title).lineLimit(1)
        Spacer(minLength: 0)
        content.lineLimit(1)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
        content.font(.footnote)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .accessibilityElement(children: .combine)
  }

  private func settingsChoice(_ isSelected: Bool, @ViewBuilder label: () -> some View) -> some View {
    HStack(spacing: 6) {
      label()
      Spacer(minLength: 0)
      if isSelected {
        Image(systemName: "checkmark").font(.headline).foregroundStyle(.green).accessibilityHidden(true)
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
