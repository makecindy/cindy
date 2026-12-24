import ExpoModulesCore
import UIKit

public class CindyComposerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyComposer")
    Constant("available") { true }
    Constant("interruptedKeyboardRecovery") { true }
    Constant("keyboardRecovery") { true }
    Constant("hardwareSubmit") { true }
    Constant("detachDraftForSend") { true }
    Constant("detachDraftAfterEdits") { true }
    Constant("imageDropZone") { true }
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
      AsyncFunction("detachDraftForSend") { (view: CindyComposerView, text: String, expectedRevision: Int) in
        view.detachDraftForSend(text, expectedRevision: expectedRevision)
      }
      AsyncFunction("detachDraftAfterEdits") { (view: CindyComposerView, text: String, expectedRevision: Int, promise: Promise) in
        view.detachDraftAfterEdits(text, expectedRevision: expectedRevision, promise: promise)
      }
      AsyncFunction("resolveLink") { (view: CindyComposerView, href: String, semantic: [String: Any]) in view.resolveLink(href, semantic: semantic) }
      AsyncFunction("insertNodes") { (view: CindyComposerView, nodes: [[String: Any]], revision: Int, start: Int, length: Int) in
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
    View(ComposerKeyboardScope.self) {
      ViewName("KeyboardScope")
      Events("onHardwareSubmit")
    }
    View(ComposerImageDropZoneView.self) {
      ViewName("ImageDropZone")
      Events("onDropActiveChange", "onDropStart", "onDropImages")
      Prop("enabled") { (view: ComposerImageDropZoneView, value: Bool) in view.setDropEnabled(value) }
      Prop("maxCount") { (view: ComposerImageDropZoneView, value: Int) in view.maxCount = value }
    }
  }
}

final class ComposerKeyboardScope: ExpoView {
  let onHardwareSubmit = EventDispatcher()

  private lazy var submitCommands = [UIKeyModifierFlags(), .command].map { flags in
    let command = UIKeyCommand(input: "\r", modifierFlags: flags, action: #selector(submit))
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  override var keyCommands: [UIKeyCommand]? {
    (super.keyCommands ?? []) + submitCommands
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(submit) { return readyEditor(in: self) != nil }
    return super.canPerformAction(action, withSender: sender)
  }

  private func readyEditor(in view: UIView) -> UITextView? {
    if let text = view as? UITextView, text.isFirstResponder, text.isEditable, text.markedTextRange == nil {
      return text
    }
    for child in view.subviews {
      if let editor = readyEditor(in: child) { return editor }
    }
    return nil
  }

  @objc private func submit() {
    guard readyEditor(in: self) != nil else { return }
    onHardwareSubmit([:])
  }
}

private let nodeKey = NSAttributedString.Key("CindyComposerNode")
private let labelKey = NSAttributedString.Key("CindyComposerLabel")
private let slashKey = NSAttributedString.Key("CindyComposerSlash")
private let wireKey = NSAttributedString.Key("CindyComposerWire")

final class ComposerTextView: UITextView {
  private let history = UndoManager()
  override var undoManager: UndoManager? { history }
  weak var owner: CindyComposerView?
  private func beginCompositionEdit(at position: UITextPosition?) -> Int? {
    let previous = owner?.compositionEditStart
    if let position { owner?.compositionEditStart = offset(from: beginningOfDocument, to: position) }
    return previous
  }
  override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
    let previous = beginCompositionEdit(at: markedTextRange?.start ?? selectedTextRange?.start)
    defer { owner?.compositionEditStart = previous }
    super.setMarkedText(markedText, selectedRange: selectedRange)
  }
  override func insertText(_ text: String) {
    let previous = beginCompositionEdit(at: markedTextRange?.start)
    defer { owner?.compositionEditStart = previous }
    super.insertText(text)
  }
  override func unmarkText() {
    let previous = beginCompositionEdit(at: markedTextRange?.start)
    defer { owner?.compositionEditStart = previous }
    super.unmarkText()
    owner?.resumeDraftDetachAfterComposition()
  }
  var atScrollTop: Bool { contentOffset.y <= -adjustedContentInset.top + 1 }
  var atScrollBottom: Bool {
    !isScrollEnabled || contentOffset.y >= contentSize.height + adjustedContentInset.bottom - bounds.height - 1
  }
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
      if owner != nil && UIPasteboard.general.hasImages { return true }
    }
    return super.canPerformAction(action, withSender: sender)
  }
  override func paste(_ sender: Any?) {
    guard isEditable, let owner else { return }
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

final class CindyComposerView: ExpoView, UITextViewDelegate, NSTextStorageDelegate, UIGestureRecognizerDelegate, UITextDropDelegate {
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
  private static let retainedEditCount = 64
  private var editStarts: [Int] = []
  private var currentEditStart: Int?
  fileprivate var compositionEditStart: Int?
  private struct DraftDetachRequest {
    let text: String
    let revision: Int
    let promise: Promise
    let id = UUID()
  }
  private var pendingDraftDetach: DraftDetachRequest?
  deinit { pendingDraftDetach?.promise.resolve(nil) }
  var foreground = UIColor.label
  var chipColor = UIColor.secondarySystemFill
  private var applying = false
  private var focusHeldForPresentation = false
  private var releasingForPresentation = false
  private static let minSoftwareKeyboardHeight: CGFloat = 100
  private var softwareKeyboardVisible = false
  private var softwareKeyboardExpected = false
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
    editor.textDropDelegate = self
    editor.textStorage.delegate = self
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
  @objc private func otherInputBegan(_ note: Notification) {
    guard (note.object as AnyObject?) !== editor else { return }
    let hadPendingFocus = focusHeldForPresentation || (recoveringKeyboard && !editor.isFirstResponder)
    guard hadPendingFocus else { return }
    recoveryGeneration &+= 1
    recoveringKeyboard = false
    focusHeldForPresentation = false
    onFocusChange(["focused": false])
  }
  @objc private func keyboardHidden() {
    guard editor.isFirstResponder, coveredByPresentation else { return }
    softwareKeyboardVisible = false
    softwareKeyboardExpected = false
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
    if editor.isFirstResponder { softwareKeyboardExpected = true }
    keyboardHiddenWhileFocused = false
  }
  @objc private func keyboardDidShow(_ note: Notification) {
    if let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
       frame.height < Self.minSoftwareKeyboardHeight {
      softwareKeyboardVisible = false
      if frame.height != 0 { softwareKeyboardExpected = false }
      keyboardHiddenWhileFocused = softwareKeyboardExpected && editor.isFirstResponder
        && !recoveringKeyboard && !releasingForPresentation
      return
    }
    if editor.isFirstResponder { softwareKeyboardExpected = true }
    softwareKeyboardVisible = true
    keyboardHiddenWhileFocused = false
  }
  @objc private func handleRecoveryTap() {
    guard recoveryTap.state == .ended, editor.isEditable, editor.isFirstResponder, keyboardHiddenWhileFocused, !recoveringKeyboard else { return }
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
    softwareKeyboardExpected = false
    editor.becomeFirstResponder()
  }
  private func recoverKeyboardIfNeeded() {
    guard editor.isEditable, editor.isFirstResponder, keyboardHiddenWhileFocused, !recoveringKeyboard, !coveredByPresentation, window != nil else { return }
    keyboardHiddenWhileFocused = false
    softwareKeyboardVisible = false
    softwareKeyboardExpected = false
    let selection = editor.selectedRange
    releasingForPresentation = true
    editor.resignFirstResponder()
    releasingForPresentation = false
    if editor.isFirstResponder {
      keyboardHiddenWhileFocused = true
      return
    }
    recoveringKeyboard = true
    recoveryGeneration &+= 1
    let generation = recoveryGeneration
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
    softwareKeyboardExpected = false
    guard focusHeldForPresentation || wasRecoveringUnfocused else { editor.resignFirstResponder(); return }
    focusHeldForPresentation = false
    onFocusChange(["focused": false])
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    editor.frame = bounds
    placeholder.frame = CGRect(x: 0, y: 3, width: bounds.width, height: textFont.lineHeight)
    measure()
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
  func detachDraftForSend(_ text: String, expectedRevision: Int) -> Int? {
    let nodes = documentNodes()
    guard expectedRevision == revision,
          nodes.allSatisfy({ $0["type"] as? String == "text" }),
          nodes.compactMap({ $0["text"] as? String }).joined() == text else { return nil }
    removeSentDraftPrefix(editor.attributedText.length)
    return revision
  }
  func detachDraftAfterEdits(_ text: String, expectedRevision: Int, promise: Promise) {
    guard pendingDraftDetach == nil else { promise.resolve(nil); return }
    let request = DraftDetachRequest(text: text, revision: expectedRevision, promise: promise)
    guard !finishDraftDetach(request) else { return }
    pendingDraftDetach = request
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
      guard let self else { return }
      guard self.pendingDraftDetach?.id == request.id else { return }
      self.pendingDraftDetach = nil
      request.promise.resolve(nil)
    }
  }
  private func finishDraftDetach(_ request: DraftDetachRequest) -> Bool {
    let prefixLength = request.text.utf16.count
    let source = editor.attributedText.string as NSString
    let editsSinceCapture = revision - request.revision
    guard prefixLength > 0, prefixLength <= source.length,
          source.substring(to: prefixLength) == request.text,
          documentNodes().allSatisfy({ $0["type"] as? String == "text" }),
          editsSinceCapture >= 0, editsSinceCapture <= editStarts.count,
          editStarts.suffix(editsSinceCapture).allSatisfy({ $0 >= prefixLength }),
          editsSinceCapture > 0 || prefixLength == source.length else {
      request.promise.resolve(nil)
      return true
    }
    if editsSinceCapture > 0, let marked = editor.markedTextRange {
      if editor.offset(from: editor.beginningOfDocument, to: marked.start) < prefixLength {
        request.promise.resolve(nil)
        return true
      }
      return false
    }
    let document = removeSentDraftPrefix(prefixLength)
    request.promise.resolve(["document": document, "revision": revision])
    return true
  }
  func resumeDraftDetachAfterComposition() {
    guard !applying, let request = pendingDraftDetach, editor.markedTextRange == nil else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, self.pendingDraftDetach?.id == request.id else { return }
      self.pendingDraftDetach = nil
      if !self.finishDraftDetach(request) { self.pendingDraftDetach = request }
    }
  }
  @discardableResult private func removeSentDraftPrefix(_ length: Int) -> [String: Any] {
    let source = editor.attributedText!
    let selection = editor.selectedRange
    let remaining = source.attributedSubstring(from: NSRange(location: length, length: source.length - length))
    deferred = nil
    applying = true
    editor.unmarkText()
    if editor.markedTextRange != nil {
      editor.setMarkedText(nil, selectedRange: NSRange(location: 0, length: 0))
    }
    editor.attributedText = remaining
    editor.typingAttributes = typingStyle
    let start = min(remaining.length, max(0, selection.location - length))
    let end = min(remaining.length, max(start, NSMaxRange(selection) - length))
    editor.selectedRange = NSRange(location: start, length: end - start)
    applying = false
    recordEdit(start: 0)
    let document: [String: Any] = ["version": 1, "nodes": documentNodes()]
    emitSelection()
    measure()
    return document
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
    textView.typingAttributes = typingStyle
    return true
  }
  private func recordEdit(start: Int) {
    revision += 1
    currentEditStart = nil
    if editStarts.count == Self.retainedEditCount { editStarts.removeFirst() }
    editStarts.append(start)
  }
  func textStorage(_ textStorage: NSTextStorage, didProcessEditing editedMask: NSTextStorage.EditActions, range editedRange: NSRange, changeInLength delta: Int) {
    guard !applying, editedMask.contains(.editedCharacters) else { return }
    currentEditStart = min(currentEditStart ?? editedRange.location, editedRange.location)
  }
  func textViewDidChange(_ textView: UITextView) {
    guard !applying else { return }
    recordEdit(start: compositionEditStart ?? currentEditStart ?? 0)
    onDocumentChange(["document": ["version": 1, "nodes": documentNodes()], "revision": revision])
    emitSelection()
    measure()
    if editor.markedTextRange == nil, let value = deferred { deferred = nil; apply(value) }
    resumeDraftDetachAfterComposition()
  }
  func textViewDidChangeSelection(_ textView: UITextView) { if !applying { emitSelection() } }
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
    guard !releasingForPresentation else { return }
    softwareKeyboardExpected = false
    recoveryGeneration &+= 1
    recoveringKeyboard = false
    focusHeldForPresentation = false
    keyboardHiddenWhileFocused = false
    onFocusChange(["focused": false])
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, willBecomeEditableForDrop drop: UITextDropRequest) -> UITextDropEditability {
    if let zone = enclosingComposerImageDropZone(), zone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) {
      return .no
    }
    return .temporary
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, proposalForDrop drop: UITextDropRequest) -> UITextDropProposal {
    if let zone = enclosingComposerImageDropZone(), zone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) {
      zone.childDropDidEnter(for: textDroppableView)
      let proposal = UITextDropProposal(operation: .copy)
      proposal.dropPerformer = .delegate
      proposal.dropProgressMode = .custom
      return proposal
    }
    let operation: UIDropOperation = drop.dropSession.localDragSession != nil ? .move : .copy
    return UITextDropProposal(operation: operation)
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, dropSessionDidEnter session: UIDropSession) {
    if let zone = enclosingComposerImageDropZone(), zone.isDropEnabled, ComposerImageDropHelper.containsImage(session) {
      zone.childDropDidEnter(for: textDroppableView)
    }
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, dropSessionDidExit session: UIDropSession) {
    enclosingComposerImageDropZone()?.childDropDidExit(for: textDroppableView)
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, dropSessionDidEnd session: UIDropSession) {
    enclosingComposerImageDropZone()?.childDropDidExit(for: textDroppableView)
  }
  func textDroppableView(_ textDroppableView: UIView & UITextDroppable, willPerformDrop drop: UITextDropRequest) {
    guard let zone = enclosingComposerImageDropZone(), zone.isDropEnabled, ComposerImageDropHelper.containsImage(drop.dropSession) else {
      return
    }
    zone.childDropDidExit(for: textDroppableView)
    zone.performImageDrop(drop.dropSession)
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
