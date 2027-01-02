import Intents
import UserNotifications

@main
enum CommunicationNotificationsTest {
  static func main() {
    let message = UNMutableNotificationContent()
    message.title = "Mochi"
    message.body = "Ready"
    let sender: [String: Any] = ["id": "companion", "avatar": ["kind": "symbol", "value": "🐱"]]
    for category in ["session-done", "session-error", "session-needs-reply"] {
      message.threadIdentifier = ""
      message.userInfo = ["category": category, "sender": sender, "collapseId": "topic"]
      let intent = NotificationService.messageIntent(for: message)
      precondition(intent?.conversationIdentifier == "topic")
      precondition(intent?.sender?.customIdentifier == "companion")
      precondition(intent?.sender?.image != nil)
      precondition(intent?.content == "Ready")
      message.threadIdentifier = "system"
      precondition(NotificationService.messageIntent(for: message)?.conversationIdentifier == "system")
      message.userInfo["sender"] = ["id": "companion"]
      precondition(NotificationService.messageIntent(for: message)?.sender?.image != nil)
      message.userInfo.removeValue(forKey: "sender")
      precondition(NotificationService.messageIntent(for: message) == nil)
    }
    message.threadIdentifier = ""
    message.userInfo = ["category": "session-done", "sender": sender]
    precondition(NotificationService.messageIntent(for: message) == nil)
    message.userInfo["collapseId"] = String(repeating: "x", count: 129)
    precondition(NotificationService.messageIntent(for: message) == nil)
    message.userInfo = ["category": "chat-message", "sender": sender, "senderName": "Mochi", "collapseId": "topic"]
    precondition(NotificationService.messageIntent(for: message) == nil)
    message.threadIdentifier = "chat"
    precondition(NotificationService.messageIntent(for: message)?.conversationIdentifier == "chat")
    print("Communication notification sender and conversation checks passed")
  }
}
