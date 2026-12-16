import ExpoModulesCore
import UIKit

final class CindyWindowLayoutView: ExpoView {
  let onGeometryChange = EventDispatcher()
  private let geometry = CindyWindowGeometry()
  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    let keyboardGuide = geometry.keyboardLayoutGuide
    geometry.keyboardOverlap = { [weak geometry, weak keyboardGuide] in
      guard let geometry, let keyboardGuide else { return 0 }
      let overlap = max(0, geometry.bounds.maxY - keyboardGuide.layoutFrame.minY)
      return overlap > geometry.safeAreaInsets.bottom ? overlap : 0
    }
    geometry.onChange = { [weak self] value in
      guard let payload = value as? [String: Any] else { return }
      self?.onGeometryChange(payload)
    }
    addSubview(geometry)
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    geometry.frame = bounds
  }
}
