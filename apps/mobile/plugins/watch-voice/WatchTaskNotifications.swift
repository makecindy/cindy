#if os(watchOS) && !SWIFT_PACKAGE
import SwiftUI
import UserNotifications
import WatchKit

struct CindyWatchTaskNotificationScenes: Scene {
  var body: some Scene {
    WKNotificationScene(controller: CindyWatchTaskNotificationController.self, category: CindyWatchTaskNotice.permission)
    WKNotificationScene(controller: CindyWatchTaskNotificationController.self, category: CindyWatchTaskNotice.question)
  }
}

private final class CindyWatchTaskNotificationController: WKUserNotificationHostingController<CindyWatchTaskNotificationView> {
  private var notice: CindyWatchTaskNotice?

  override class var isInteractive: Bool { true }
  override var body: CindyWatchTaskNotificationView {
    CindyWatchTaskNotificationView(controller: .shared, notice: notice) { [weak self] in
      self?.performDismissAction()
    }
  }

  override func didReceive(_ notification: UNNotification) {
    notificationActions = []
    let content = notification.request.content
    notice = CindyWatchTaskNotice(category: content.categoryIdentifier, body: content.body,
                                  userInfo: content.userInfo, delivered: notification.date)
    if notice != nil && WatchVoiceController.shared.snapshot.transportMode == .phoneCompanion {
      WatchVoiceController.shared.refreshAll()
    }
  }
}

private struct CindyWatchTaskNotificationView: View {
  @ObservedObject var controller: WatchVoiceController
  let notice: CindyWatchTaskNotice?
  let dismiss: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if controller.canSubmitInteraction, let notice, notice.category == CindyWatchTaskNotice.permission,
         let item = controller.approvals.first(where: { notice.matches($0.deviceId, $0.sessionId, $0.requestId) }),
         notice.canApprove(item) {
        Text(verbatim: item.title).font(.headline)
        Text(verbatim: item.detail).font(.footnote)
        let busy = controller.submittingApprovalIds.contains(item.requestId)
        Button("watch.approval.allow") {
          guard notice.canApprove(item), controller.approvals.first(where: { $0.requestId == item.requestId }) == item else { return }
          controller.resolveApproval(requestId: item.requestId, decision: .allowOnce)
          if controller.submittingApprovalIds.contains(item.requestId) { dismiss() }
        }
        .disabled(busy)
        .watchPrimaryGesture(!busy)
        Button("watch.approval.deny", role: .destructive) {
          guard notice.canApprove(item), controller.approvals.first(where: { $0.requestId == item.requestId }) == item else { return }
          controller.resolveApproval(requestId: item.requestId, decision: .deny)
          if controller.submittingApprovalIds.contains(item.requestId) { dismiss() }
        }
        .disabled(busy)
      } else if controller.canSubmitInteraction, let notice, notice.category == CindyWatchTaskNotice.question,
                let item = controller.questions.first(where: { notice.matches($0.deviceId, $0.sessionId, $0.id) }),
                !item.requiresPhone, notice.canAnswer(question: item.question, labels: item.options) {
        Text(verbatim: item.question).font(.headline)
        let busy = controller.submittingQuestionIds.contains(item.id)
        ForEach(item.options, id: \.self) { option in
          Button(option) {
            guard notice.canAnswer(question: item.question, labels: item.options), controller.questions.contains(item) else { return }
            controller.answerQuestion(item, option: option)
            if controller.submittingQuestionIds.contains(item.id) { dismiss() }
          }
          .disabled(busy)
          .watchPrimaryGesture(!busy && item.options.first == option)
        }
      } else {
        Text(notice?.category == CindyWatchTaskNotice.question ? "watch.question.usePhone" : "watch.approval.usePhone")
        if let notice, controller.sessions.contains(where: { $0.deviceId == notice.deviceId && $0.id == notice.sessionId }) {
          Button("watch.detail.openPhone") { controller.openOnPhone(deviceId: notice.deviceId, sessionId: notice.sessionId) }
        }
        if controller.showHandoffHint { Text("watch.detail.handoffHint").font(.footnote) }
      }
    }
    .privacySensitive()
  }
}
#endif
