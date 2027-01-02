import Intents
import os
import UIKit
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  private static let logger = Logger(
    subsystem: Bundle.main.bundleIdentifier ?? "CindyNotificationService",
    category: "communication"
  )
  private let completionLock = NSLock()
  private var handler: ((UNNotificationContent) -> Void)?
  private var original: UNNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    completionLock.lock()
    handler = contentHandler
    original = request.content
    completionLock.unlock()

    var content = request.content
    if let link = content.userInfo["deepLink"] as? String, link.hasPrefix("cindy://agent-net-notification") {
      guard let payload = AgentNetNotifications.open(link), let next = content.mutableCopy() as? UNMutableNotificationContent else {
        Self.logger.error("Agent-Net encrypted notification open failed")
        finish(UNMutableNotificationContent()); return
      }
      next.title = payload["title"] as? String ?? "Cindy"
      next.body = payload["body"] as? String ?? ""
      next.threadIdentifier = payload["collapseId"] as? String ?? ""
      next.userInfo = payload
      content = next
      completionLock.lock(); original = next; completionLock.unlock()
    }
    guard let intent = Self.messageIntent(for: content) else { finish(content); return }
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    interaction.donate { [weak self] error in
      guard let self else { return }
      if let error {
        Self.logger.error("INSendMessageIntent donation failed: \(error.localizedDescription, privacy: .public)")
        self.finish(content)
        return
      }
      do {
        self.finish(try content.updating(from: intent))
      } catch {
        Self.logger.error("UNNotificationContent updating(from:) failed: \(error.localizedDescription, privacy: .public)")
        self.finish(content)
      }
    }
  }

  static func messageIntent(for content: UNNotificationContent) -> INSendMessageIntent? {
    let category = content.userInfo["category"] as? String
    let isChat = category == "chat-message"
    let isGroup = isChat && (content.userInfo["conversationKind"] as? String) != "direct"
    guard ["session-done", "session-error", "session-needs-reply"].contains(category ?? "") || isChat,
          let senderData = content.userInfo["sender"] as? [String: Any],
          let id = senderData["id"] as? String, !id.isEmpty, id.utf8.count <= 128,
          !content.title.isEmpty else { return nil }
    var conversation = content.threadIdentifier
    if conversation.isEmpty {
      guard !isChat, let collapseId = content.userInfo["collapseId"] as? String,
            !collapseId.isEmpty, collapseId.utf8.count <= 128 else { return nil }
      conversation = collapseId
    }
    let senderName = isChat ? (content.userInfo["senderName"] as? String ?? "") : content.title
    guard !senderName.isEmpty else { return nil }
    let prefix = senderName + ": "
    let message = isChat && content.body.hasPrefix(prefix) ? String(content.body.dropFirst(prefix.count)) : content.body
    let sender = INPerson(
      personHandle: INPersonHandle(value: id, type: .unknown),
      nameComponents: nil,
      displayName: senderName,
      image: Self.avatar(senderData["avatar"], name: senderName),
      contactIdentifier: nil,
      customIdentifier: id
    )
    let intent = INSendMessageIntent(
      recipients: nil,
      outgoingMessageType: .outgoingMessageText,
      content: message,
      speakableGroupName: isGroup ? INSpeakableString(spokenPhrase: content.title) : nil,
      conversationIdentifier: conversation,
      serviceName: nil,
      sender: sender,
      attachments: nil
    )
    if isGroup, let count = content.userInfo["recipientCount"] as? Int, count > 0 {
      let metadata = INSendMessageIntentDonationMetadata()
      metadata.recipientCount = count
      intent.donationMetadata = metadata
    }
    return intent
  }

  override func serviceExtensionTimeWillExpire() {
    completionLock.lock()
    let fallback = original
    completionLock.unlock()
    if let fallback { finish(fallback) }
  }

  private func finish(_ content: UNNotificationContent) {
    completionLock.lock()
    let callback = handler
    handler = nil
    original = nil
    completionLock.unlock()
    callback?(NotificationRetirement.isRetired(content.userInfo) ? UNMutableNotificationContent() : content)
  }

  static func avatar(_ input: Any?, name: String) -> INImage? {
    let avatar = input as? [String: String]
    let value = avatar?["value"] ?? ""
    if avatar?["kind"] == "jpeg", value.utf8.count <= 2048,
       let data = Data(base64Encoded: value),
       let image = UIImage(data: data), image.size.width <= 128, image.size.height <= 128 {
      return INImage(imageData: data)
    }
    if avatar?["kind"] == "preset", ["cindy", "dash", "lizi"].contains(value),
       let image = UIImage(named: "teammate-" + value), let data = image.pngData() {
      return INImage(imageData: data)
    }
    let symbol = avatar?["kind"] == "symbol" && value.count == 1 && value.utf16.count <= 32
      ? value : String(name.prefix(1)).uppercased()
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 80), format: format).image { context in
      UIColor.systemGray5.setFill()
      context.fill(CGRect(x: 0, y: 0, width: 80, height: 80))
      let text = symbol as NSString
      let attributes: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: 44), .foregroundColor: UIColor.label,
      ]
      let size = text.size(withAttributes: attributes)
      text.draw(at: CGPoint(x: (80 - size.width) / 2, y: (80 - size.height) / 2), withAttributes: attributes)
    }
    return image.pngData().map { INImage(imageData: $0) }
  }
}
