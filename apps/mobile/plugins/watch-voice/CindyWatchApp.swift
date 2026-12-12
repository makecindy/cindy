#if os(watchOS)
import SwiftUI

@main
struct CindyWatchApp: App {
  @StateObject private var controller = WatchVoiceController()
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      WatchVoiceRootView(controller: controller)
        .onChange(of: scenePhase) { _, nextPhase in
          controller.updateWristState(
            sceneActive: nextPhase == .active,
            luminanceReduced: false
          )
        }
    }
  }
}

struct WatchVoiceRootView: View {
  @ObservedObject var controller: WatchVoiceController
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var showCompanions = false

  var body: some View {
    NavigationStack {
      VStack(spacing: 8) {
        headerView
        statusOrbView
        if !isLuminanceReduced && !controller.snapshot.lowPowerUi {
          captionPreview
        }
        controlsView
      }
      .padding(.horizontal, 8)
      .toolbar {
        if !controller.companions.isEmpty && !isLuminanceReduced {
          ToolbarItem(placement: .topBarTrailing) {
            Button {
              showCompanions = true
            } label: {
              Image(systemName: "person.2")
            }
          }
        }
      }
      .sheet(isPresented: $showCompanions) {
        List(controller.companions) { buddy in
          Button {
            controller.selectCompanion(buddy.id)
            showCompanions = false
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(buddy.name)
                .font(.headline)
              if let host = buddy.hostName {
                Text(buddy.hostOnline ? host : "\(host) · Offline")
                  .font(.caption2)
                  .foregroundStyle(.secondary)
              }
            }
          }
        }
      }
    }
    .onChange(of: isLuminanceReduced) { _, dimmed in
      controller.updateWristState(sceneActive: !dimmed, luminanceReduced: dimmed)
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
        }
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
      HStack(spacing: 10) {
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
    } else {
      Button {
        controller.startCall(audioMode: .watchAudio)
      } label: {
        Label(
          controller.snapshot.phase == .paused ? "Resume" : "Talk",
          systemImage: "waveform"
        )
      }
      .buttonStyle(.borderedProminent)
      .tint(.green)
      .disabled(controller.snapshot.phoneProximity != .nearbyReachable)
    }
  }

  private var orbSymbol: String {
    switch controller.snapshot.phase {
    case .speaking: return "speaker.wave.2.fill"
    case .listening: return controller.snapshot.muted ? "mic.slash.fill" : "waveform"
    case .connecting, .thinking, .preparing, .reconnecting: return "ellipsis"
    case .paused, .error: return "iphone.slash"
    case .idle: return "waveform"
    }
  }

  private var statusText: String {
    if controller.snapshot.phoneProximity == .awayStandalone {
      return "iPhone Away"
    }
    if controller.snapshot.phoneProximity == .notPaired || controller.snapshot.phoneProximity == .appNotInstalled {
      return "Open Cindy on iPhone"
    }
    switch controller.snapshot.phase {
    case .idle: return controller.activeHostName.isEmpty ? "Ready" : controller.activeHostName
    case .connecting: return "Connecting…"
    case .listening: return controller.snapshot.muted ? "Muted" : "Listening"
    case .thinking: return "Thinking…"
    case .preparing: return "Preparing…"
    case .speaking: return "Speaking · Tap to Interrupt"
    case .reconnecting: return "Reconnecting…"
    case .paused: return "Paused"
    case .error: return controller.snapshot.error?.rawValue ?? "Unavailable"
    }
  }

  private var statusColor: Color {
    switch controller.snapshot.phase {
    case .listening: return controller.snapshot.muted ? .orange : .green
    case .speaking: return .blue
    case .connecting, .thinking, .preparing, .reconnecting: return .yellow
    case .paused, .error: return .red
    case .idle: return controller.snapshot.phoneProximity == .nearbyReachable ? .secondary : .orange
    }
  }
}
#endif
