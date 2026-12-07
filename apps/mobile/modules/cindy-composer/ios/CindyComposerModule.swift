import ExpoModulesCore
import UIKit

public class CindyComposerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyComposer")
    Constant("available") { true }
    Constant("keyboardRecovery") { true }
    View(CindyComposerView.self) {
      Events("onDocumentChange", "onSelectionChange", "onFocusChange", "onContentHeight", "onScrollEdge", "onPasteText", "onPasteImages")
      Prop("document") { (view: CindyComposerView, value: [String: Any]) in view.apply(value) }
      Prop("colorScheme") { (view: CindyComposerView, value: String) in
        view.overrideUserInterfaceStyle = value == "dark" ? .dark : .light
        view.editor.keyboardAppearance = value == "dark" ? .dark : .light
      }
      Prop("placeholder") { (view: CindyComposerView, value: String) in view.placeholder.text = value }
      Prop("editable") { (view: CindyComposerView, value: Bool) in view.editor.isEditable = value }
      Prop("textColor") { (view: CindyComposerView, value: UIColor) in view.foreground = value; view.updateStyle() }
      Prop("caretColor") { (view: CindyComposerView, value: UIColor) in view.editor.tintColor = value }
      Prop("placeholderColor") { (view: CindyComposerView, value: UIColor) in view.placeholder.textColor = value }
      Prop("chipColor") { (view: CindyComposerView, value: UIColor) in view.chipColor = value; view.updateStyle() }
      Prop("inputLabel") { (view: CindyComposerView, value: String) in view.editor.accessibilityLabel = value }
      Prop("inputHint") { (view: CindyComposerView, value: String) in view.editor.accessibilityHint = value }
      Prop("inputID") { (view: CindyComposerView, value: String) in view.editor.accessibilityIdentifier = value }
      AsyncFunction("focus") { (view: CindyComposerView) in view.focus() }
      AsyncFunction("blur") { (view: CindyComposerView) in view.blur() }
      AsyncFunction("setDocument") { (view: CindyComposerView, value: [String: Any], offset: Int, focus: Bool) in
        guard view.apply(value) else { return }
        view.editor.selectedRange = NSRange(location: min(max(0, offset), view.editor.attributedText.length), length: 0)
        view.revealCaret()
        if focus { view.focus() }
        view.emitSelection()
      }
      AsyncFunction("resolveLink") { (view: CindyComposerView, href: String, semantic: [String: Any]) in view.resolveLink(href, semantic: semantic) }
      AsyncFunction("insertNodes") { (view: CindyComposerView, nodes: [[String: Any]], revision: Int, start: Int, length: Int) in
        // JS paste parsing must never replace text typed after the paste request.
        guard revision < 0 || revision == view.revision else { return false }
        if start >= 0 {
          guard start <= view.editor.attributedText.length, length >= 0, length <= view.editor.attributedText.length - start else { return false }
          guard view.editor.selectedRange == NSRange(location: start + length, length: 0) else { return false }
          view.editor.selectedRange = NSRange(location: start, length: length)
        }
        view.insert(nodes, recordUndo: revision < 0)
        return true
      }
    }
  }
}

private let nodeKey = NSAttributedString.Key("CindyComposerNode")
private let labelKey = NSAttributedString.Key("CindyComposerLabel")
private let slashKey = NSAttributedString.Key("CindyComposerSlash")
private let wireKey = NSAttributedString.Key("CindyComposerWire")

final class ComposerTextView: UITextView {
  // UITextView creates its own manager lazily after keyboard editing. Pasting
  // semantic content must also work as the first edit in an empty composer.
  private let history = UndoManager()
  override var undoManager: UndoManager? { history }
  weak var owner: CindyComposerView?
  var atScrollTop: Bool { contentOffset.y <= -adjustedContentInset.top + 1 }
  var atScrollBottom: Bool {
    !isScrollEnabled || contentOffset.y >= contentSize.height + adjustedContentInset.bottom - bounds.height - 1
  }
  // Dragging past an edge resizes the composer (JS body drag). Not starting the
  // pan here keeps UIKit's rubber band from claiming that touch first.
  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if gestureRecognizer === panGestureRecognizer {
      let dy = panGestureRecognizer.translation(in: self).y
      if (dy > 0 && atScrollTop) || (dy < 0 && atScrollBottom) { return false }
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }
  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(UIResponderStandardEditActions.paste(_:)) {
      guard isEditable, isSelectable, isUserInteractionEnabled, !isHidden, alpha > 0.01 else { return false }
      // UITextView's default validation only considers its own supported paste
      // types. Images are handled as attachments below, not as inline text.
      // hasImages checks availability without reading clipboard contents.
      if owner != nil && UIPasteboard.general.hasImages { return true }
    }
    return super.canPerformAction(action, withSender: sender)
  }
  override func paste(_ sender: Any?) {
    guard isEditable, let owner else { return }
    // Read clipboard only from the explicit system Paste action.
    if let images = UIPasteboard.general.images, !images.isEmpty {
      var payload: [String] = []
      var bytes = 0
      for image in images.prefix(20) {
        guard let data = image.pngData(), data.count <= 30_000_000 - bytes else {
          owner.onPasteImages(["images": []]); return
        }
        bytes += data.count
        payload.append(data.base64EncodedString())
      }
      owner.onPasteImages(["images": payload])
    } else if let text = UIPasteboard.general.string {
      guard text.utf16.count <= 4_000_000, selectedTextRange != nil else { return }
      let start = selectedRange.location
      owner.insert([["node": ["type": "text", "text": text], "label": "", "wire": text]])
      owner.onPasteText(["text": text, "revision": owner.revision, "start": start, "length": text.utf16.count])
    } else { super.paste(sender) }
  }
  override func copy(_ sender: Any?) {
    guard selectedRange.length > 0 else { return }
    let part = attributedText.attributedSubstring(from: selectedRange)
    var result = ""
    part.enumerateAttributes(in: NSRange(location: 0, length: part.length)) { attrs, range, _ in
      result += attrs[wireKey] as? String ?? part.attributedSubstring(from: range).string
    }
    UIPasteboard.general.string = result
  }
  override func cut(_ sender: Any?) {
    copy(sender)
    owner?.insert([])
  }
}

final class CindyComposerView: ExpoView, UITextViewDelegate, UIGestureRecognizerDelegate {
  let onDocumentChange = EventDispatcher()
  let onSelectionChange = EventDispatcher()
  let onFocusChange = EventDispatcher()
  let onContentHeight = EventDispatcher()
  let onScrollEdge = EventDispatcher()
  let onPasteText = EventDispatcher()
  let onPasteImages = EventDispatcher()
  let editor = ComposerTextView()
  let placeholder = UILabel()
  var revision = 0
  var foreground = UIColor.label
  var chipColor = UIColor.secondarySystemFill
  private var applying = false
  // A sheet or alert presented over the composer takes the keyboard away while
  // the editor stays first responder, and UIKit does not bring it back: a later
  // tap on the still-focused editor only opens the edit menu, and focus() is a
  // no-op. The editor gives up first responder quietly so the next tap or
  // focus() starts editing again with a keyboard; JS keeps the composer open.
  private var focusHeldForPresentation = false
  private var releasingForPresentation = false
  private static let minSoftwareKeyboardHeight: CGFloat = 100
  // Tracks whether a real software keyboard (>= 100pt, not a hardware shortcut bar)
  // is currently shown, preventing hardware keyboards or our own recovery resign from
  // arming/re-arming tap recovery.
  private var softwareKeyboardVisible = false
  // Covers hides where UIKit leaves editor first responder outside a detectable
  // presentation (e.g. system overlay / third-party keyboard hide).
  private var keyboardHiddenWhileFocused = false
  private var recoveringKeyboard = false
  private var recoveryGeneration: UInt = 0
  private lazy var recoveryTap: UITapGestureRecognizer = {
    let tap = UITapGestureRecognizer(target: self, action: #selector(handleRecoveryTap))
    tap.cancelsTouchesInView = false
    tap.delaysTouchesBegan = false
    tap.delaysTouchesEnded = false
    tap.delegate = self
    return tap
  }()
  // JS 写入的转写(未聚焦、系统不会自动滚)要跟住插入点;用户拖动或开始编辑后交还给系统。
  private var followsCaret = false
  private var lastHeight: CGFloat = 0
  private var lastScrollEdge: (top: Bool, bottom: Bool)?
  private var deferred: [String: Any]?
  private var textFont: UIFont { UIFont.preferredFont(forTextStyle: .body) }
  private var typingStyle: [NSAttributedString.Key: Any] { [.font: textFont, .foregroundColor: foreground] }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    editor.attributedText = NSAttributedString(string: "")
    editor.owner = self
    editor.delegate = self
    editor.backgroundColor = .clear
    editor.textContainerInset = UIEdgeInsets(top: 3, left: 0, bottom: 3, right: 0)
    editor.textContainer.lineFragmentPadding = 0
    editor.adjustsFontForContentSizeCategory = true
    editor.keyboardDismissMode = .interactive
    editor.alwaysBounceVertical = false
    editor.addGestureRecognizer(recoveryTap)
    placeholder.numberOfLines = 1
    placeholder.isUserInteractionEnabled = false
    placeholder.isAccessibilityElement = false
    addSubview(editor)
    editor.addSubview(placeholder)
    updateStyle()
    for name in [UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(keyboardHidden), name: name, object: nil)
    }
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardDidHide), name: UIResponder.keyboardDidHideNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillShow(_:)), name: UIResponder.keyboardWillShowNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(keyboardDidShow(_:)), name: UIResponder.keyboardDidShowNotification, object: nil)
    for name in [UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(otherInputBegan), name: name, object: nil)
    }
  }
  private static func isSoftwareKeyboardFrame(_ note: Notification) -> Bool {
    guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
      return true
    }
    return frame.height >= minSoftwareKeyboardHeight
  }
  // Typing moved to a field inside the sheet: the composer is no longer focused.
  @objc private func otherInputBegan(_ note: Notification) {
    guard (note.object as AnyObject?) !== editor else { return }
    let hadPendingFocus = focusHeldForPresentation || (recoveringKeyboard && !editor.isFirstResponder)
    guard hadPendingFocus else { return }
    recoveryGeneration &+= 1
    recoveringKeyboard = false
    focusHeldForPresentation = false
    onFocusChange(["focused": false])
  }
  // Checked again when the keyboard has finished hiding: a SwiftUI sheet is
  // registered as presented only after the hide has started.
  @objc private func keyboardHidden() {
    guard editor.isFirstResponder, coveredByPresentation else { return }
    softwareKeyboardVisible = false
    keyboardHiddenWhileFocused = false
    recoveringKeyboard = false
    recoveryGeneration &+= 1
    focusHeldForPresentation = true
    releasingForPresentation = true
    editor.resignFirstResponder()
    releasingForPresentation = false
  }
  @objc private func keyboardDidHide() {
    let wasVisible = softwareKeyboardVisible
    softwareKeyboardVisible = false
    guard wasVisible, editor.isFirstResponder, !releasingForPresentation, !recoveringKeyboard else { return }
    keyboardHiddenWhileFocused = true
  }
  @objc private func keyboardWillShow(_ note: Notification) {
    guard Self.isSoftwareKeyboardFrame(note) else { return }
    keyboardHiddenWhileFocused = false
  }
  @objc private func keyboardDidShow(_ note: Notification) {
    guard Self.isSoftwareKeyboardFrame(note) else { return }
    softwareKeyboardVisible = true
    keyboardHiddenWhileFocused = false
  }
  @objc private func handleRecoveryTap() {
    guard recoveryTap.state == .ended, editor.isEditable, editor.isFirstResponder, keyboardHiddenWhileFocused, !recoveringKeyboard else { return }
    // Defer resign/refocus off the gesture action so UIKit finishes touch handling first.
    let generation = recoveryGeneration
    DispatchQueue.main.async { [weak self] in
      guard let self, self.recoveryGeneration == generation else { return }
      self.recoverKeyboardIfNeeded()
    }
  }
  func focus() {
    if editor.isFirstResponder {
      recoverKeyboardIfNeeded()
      return
    }
    recoveryGeneration &+= 1
    recoveringKeyboard = false
    editor.becomeFirstResponder()
  }
  private func recoverKeyboardIfNeeded() {
    guard editor.isEditable, editor.isFirstResponder, keyboardHiddenWhileFocused, !recoveringKeyboard, !coveredByPresentation, window != nil else { return }
    keyboardHiddenWhileFocused = false
    softwareKeyboardVisible = false
    let selection = editor.selectedRange
    releasingForPresentation = true
    editor.resignFirstResponder()
    releasingForPresentation = false
    if editor.isFirstResponder {
      // Resign did not take effect; keep recovery armed instead of locking out later taps.
      keyboardHiddenWhileFocused = true
      return
    }
    recoveringKeyboard = true
    recoveryGeneration &+= 1
    let generation = recoveryGeneration
    // Always re-focus on the next run loop turn so UIKit finishes resign teardown first.
    DispatchQueue.main.async { [weak self] in
      guard let self, self.recoveryGeneration == generation else { return }
      self.recoveringKeyboard = false
      if self.editor.isFirstResponder { return }
      if self.coveredByPresentation {
        self.focusHeldForPresentation = true
        return
      }
      if self.editor.isEditable, self.window != nil {
        self.editor.selectedRange = selection
        if self.editor.becomeFirstResponder() && self.editor.isFirstResponder {
          return
        }
      }
      self.focusHeldForPresentation = false
      self.onFocusChange(["focused": false])
    }
  }
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    gestureRecognizer === recoveryTap
  }
  /// Something presented in this window or another visible app window sits above
  /// the editor: a React Native modal, an alert window (RCTAlertController), or
  /// a SwiftUI sheet presented by a child hosting controller.
  private var coveredByPresentation: Bool {
    guard let window else { return false }
    if let scene = window.windowScene {
      for other in scene.windows where other !== window && !other.isHidden && other.alpha > 0.01 {
        let name = NSStringFromClass(type(of: other))
        if name.contains("Keyboard") || name.contains("TextEffects") { continue }
        if other.windowLevel >= window.windowLevel && (other.isKeyWindow || other.rootViewController?.presentedViewController != nil) {
          return true
        }
      }
    }
    guard let root = window.rootViewController else { return false }
    var pending = [root]
    var seen = Set<ObjectIdentifier>()
    while let controller = pending.popLast() {
      guard seen.insert(ObjectIdentifier(controller)).inserted else { continue }
      if let presented = controller.presentedViewController {
        if let cover = presented.viewIfLoaded, !isDescendant(of: cover) { return true }
        pending.append(presented)
      }
      pending.append(contentsOf: controller.children)
    }
    return false
  }
  func blur() {
    let wasRecoveringUnfocused = recoveringKeyboard && !editor.isFirstResponder
    recoveryGeneration &+= 1
    keyboardHiddenWhileFocused = false
    recoveringKeyboard = false
    guard focusHeldForPresentation || wasRecoveringUnfocused else { editor.resignFirstResponder(); return }
    focusHeldForPresentation = false
    onFocusChange(["focused": false])
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    editor.frame = bounds
    placeholder.frame = CGRect(x: 0, y: 3, width: bounds.width, height: textFont.lineHeight)
    measure()
    // 输入框随内容长高时 bounds 晚于文字到位,长高后再对齐一次插入点。
    if followsCaret { scrollCaretVisible() }
  }
  func updateStyle() {
    guard editor.markedTextRange == nil else { return }
    applying = true
    let range = NSRange(location: 0, length: editor.textStorage.length)
    editor.textStorage.addAttributes(typingStyle, range: range)
    editor.textStorage.enumerateAttribute(nodeKey, in: range, options: .reverse) { value, span, _ in
      guard let node = value as? [String: Any] else { return }
      let label = editor.textStorage.attribute(labelKey, at: span.location, effectiveRange: nil) as? String ?? ""
      let wire = editor.textStorage.attribute(wireKey, at: span.location, effectiveRange: nil) as? String ?? ""
      editor.textStorage.replaceCharacters(in: span, with: makeText([["node": node, "label": label, "wire": wire]]))
    }
    applying = false
    editor.typingAttributes = typingStyle
    placeholder.font = textFont
  }
  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory || traitCollection.hasDifferentColorAppearance(comparedTo: previousTraitCollection) { updateStyle(); measure() }
  }
  private func makeText(_ nodes: [[String: Any]]) -> NSAttributedString {
    let result = NSMutableAttributedString(string: "")
    for item in nodes {
      guard let node = item["node"] as? [String: Any] else { continue }
      if node["type"] as? String == "text" {
        var attributes = typingStyle
        if let slash = node["slashCommand"] as? String { attributes[slashKey] = slash }
        result.append(NSAttributedString(string: node["text"] as? String ?? "", attributes: attributes))
      } else {
        let label = item["label"] as? String ?? ""
        let font = UIFont.preferredFont(forTextStyle: .subheadline)
        let size = CGSize(width: min(240, max(30, (label as NSString).size(withAttributes: [.font: font]).width + 16)), height: font.lineHeight + 6)
        let image = UIGraphicsImageRenderer(size: size).image { context in
          chipColor.setFill()
          UIBezierPath(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: size.height / 2).fill()
          let paragraph = NSMutableParagraphStyle(); paragraph.lineBreakMode = .byTruncatingTail
          (label as NSString).draw(in: CGRect(x: 8, y: 3, width: size.width - 16, height: font.lineHeight), withAttributes: [.font: font, .foregroundColor: foreground, .paragraphStyle: paragraph])
        }
        let attachment = NSTextAttachment(); attachment.image = image; attachment.accessibilityLabel = label
        attachment.bounds = CGRect(x: 0, y: textFont.descender - 3, width: size.width, height: size.height)
        let atom = NSMutableAttributedString(attachment: attachment)
        atom.addAttributes([nodeKey: node, labelKey: label, wireKey: item["wire"] as? String ?? ""], range: NSRange(location: 0, length: 1))
        result.append(atom)
      }
    }
    return result
  }
  @discardableResult func apply(_ value: [String: Any]) -> Bool {
    guard (value["ack"] as? Int ?? 0) >= revision else { return false }
    if editor.markedTextRange != nil { deferred = value; return false }
    guard let nodes = value["nodes"] as? [[String: Any]] else { return false }
    let next = makeText(nodes)
    if NSArray(array: documentNodes()).isEqual(to: nodes.compactMap { $0["node"] as? [String: Any] }) { return true }
    applying = true
    let range = editor.selectedRange
    let wasEmpty = editor.attributedText.length == 0
    editor.attributedText = next
    editor.typingAttributes = typingStyle
    if let caret = value["caret"] as? Int {
      editor.selectedRange = NSRange(location: min(max(0, caret), next.length), length: 0)
    } else {
      editor.selectedRange = wasEmpty ? NSRange(location: next.length, length: 0) : NSRange(location: min(range.location, next.length), length: min(range.length, max(0, next.length - range.location)))
    }
    applying = false
    emitSelection()
    measure()
    if value["caret"] is Int { revealCaret() }
    return true
  }
  func resolveLink(_ href: String, semantic: [String: Any]) {
    guard editor.markedTextRange == nil else { return }
    let text = NSMutableAttributedString(attributedString: editor.attributedText)
    var changed = false
    text.enumerateAttribute(nodeKey, in: NSRange(location: 0, length: text.length), options: .reverse) { value, range, _ in
      guard var node = value as? [String: Any], node["type"] as? String == "session-link", node["href"] as? String == href, node["titled"] as? Bool != true else { return }
      changed = true
      for (key, value) in semantic { node[key] = value }
      node["titled"] = true
      let wire = text.attribute(wireKey, at: range.location, effectiveRange: nil) as? String ?? href
      text.replaceCharacters(in: range, with: makeText([["node": node, "label": semantic["label"] as? String ?? href, "wire": wire]]))
    }
    if changed { restore(text, selection: editor.selectedRange, recordUndo: false) }
  }
  func insert(_ nodes: [[String: Any]], recordUndo: Bool = true) {
    let next = NSMutableAttributedString(attributedString: editor.attributedText)
    let range = editor.selectedRange
    let inserted = makeText(nodes)
    next.replaceCharacters(in: range, with: inserted)
    restore(next, selection: NSRange(location: range.location + inserted.length, length: 0), recordUndo: recordUndo)
  }
  private func restore(_ text: NSAttributedString, selection: NSRange, recordUndo: Bool = true) {
    let old = NSAttributedString(attributedString: editor.attributedText)
    let oldSelection = editor.selectedRange
    applying = true
    editor.textStorage.setAttributedString(text)
    editor.selectedRange = selection
    editor.typingAttributes = typingStyle
    applying = false
    if recordUndo { editor.undoManager?.registerUndo(withTarget: self) { target in target.restore(old, selection: oldSelection) } }
    textViewDidChange(editor)
  }
  private func documentNodes() -> [[String: Any]] {
    var nodes: [[String: Any]] = []
    let text = editor.attributedText ?? NSAttributedString(string: "")
    text.enumerateAttributes(in: NSRange(location: 0, length: text.length)) { attrs, range, _ in
      if let node = attrs[nodeKey] as? [String: Any] { nodes.append(node) }
      else {
        let value = text.attributedSubstring(from: range).string
        if let slash = attrs[slashKey] as? String, slash == value {
          nodes.append(["type": "text", "text": value, "slashCommand": slash])
        } else if let last = nodes.last, last["slashCommand"] == nil, last["type"] as? String == "text", let before = last["text"] as? String {
          nodes[nodes.count - 1] = ["type": "text", "text": before + value]
        } else { nodes.append(["type": "text", "text": value]) }
      }
    }
    return nodes
  }
  func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
    // A selected slash command is a mark on its existing letters, never on new typing.
    textView.typingAttributes = typingStyle
    return true
  }
  func textViewDidChange(_ textView: UITextView) {
    guard !applying else { return }
    revision += 1
    onDocumentChange(["document": ["version": 1, "nodes": documentNodes()], "revision": revision])
    emitSelection()
    measure()
    if editor.markedTextRange == nil, let value = deferred { deferred = nil; apply(value) }
  }
  func textViewDidChangeSelection(_ textView: UITextView) { if !applying { emitSelection() } }
  // Which end the text is scrolled to: JS decides from this whether a drag on the
  // text scrolls it or resizes the composer.
  func scrollViewDidScroll(_ scrollView: UIScrollView) { emitScrollEdge() }
  private func emitScrollEdge() {
    let top = editor.atScrollTop
    let bottom = editor.atScrollBottom
    if let last = lastScrollEdge, last.top == top, last.bottom == bottom { return }
    lastScrollEdge = (top, bottom)
    onScrollEdge(["atTop": top, "atBottom": bottom])
  }
  func emitSelection() {
    onSelectionChange(["start": editor.selectedRange.location, "end": NSMaxRange(editor.selectedRange), "revision": revision])
  }
  func textViewDidBeginEditing(_ textView: UITextView) {
    focusHeldForPresentation = false
    keyboardHiddenWhileFocused = false
    followsCaret = false
    onFocusChange(["focused": true])
  }
  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { followsCaret = false }
  func revealCaret() {
    followsCaret = true
    scrollCaretVisible()
  }
  private func scrollCaretVisible() {
    guard let end = editor.selectedTextRange?.end else { return }
    editor.layoutIfNeeded()
    var rect = editor.caretRect(for: end)
    guard !rect.isNull, !rect.isInfinite else { return }
    rect.size.height += editor.textContainerInset.bottom
    editor.scrollRectToVisible(rect, animated: false)
  }
  func textViewDidEndEditing(_ textView: UITextView) {
    // The quiet release keeps JS focused until the user or focus()/blur() decides.
    guard !releasingForPresentation else { return }
    recoveryGeneration &+= 1
    recoveringKeyboard = false
    focusHeldForPresentation = false
    keyboardHiddenWhileFocused = false
    onFocusChange(["focused": false])
  }
  private func measure() {
    placeholder.isHidden = editor.attributedText.length > 0
    guard bounds.width > 0 else { return }
    let height = ceil(editor.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height)
    editor.isScrollEnabled = height > bounds.height + 1
    if !editor.isScrollEnabled && editor.contentOffset != .zero {
      editor.contentOffset = .zero
    }
    if height != lastHeight { lastHeight = height; onContentHeight(["height": height]) }
    emitScrollEdge()
  }
}
