import AppKit

let source = URL(fileURLWithPath: CommandLine.arguments[1])
let directory = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
guard let icon = NSImage(contentsOf: source) else { throw CocoaError(.fileReadCorruptFile) }
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        guard let surface = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0), let context = NSGraphicsContext(bitmapImageRep: surface) else {
            throw CocoaError(.fileWriteUnknown)
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        let factor = CGFloat(pixels) / 128
        context.cgContext.scaleBy(x: factor, y: factor)
        context.imageInterpolation = .high
        icon.draw(in: NSRect(x: 0, y: 0, width: 128, height: 128))
        let badge = NSBezierPath(roundedRect: NSRect(x: 72, y: 8, width: 49, height: 43), xRadius: 11, yRadius: 11)
        NSColor(srgbRed: 0.06, green: 0.43, blue: 0.92, alpha: 1).setFill()
        badge.fill()
        NSColor.white.setStroke()
        badge.lineWidth = 3
        badge.stroke()
        let screen = NSBezierPath(roundedRect: NSRect(x: 82, y: 23, width: 29, height: 19), xRadius: 3, yRadius: 3)
        screen.move(to: NSPoint(x: 96.5, y: 23))
        screen.line(to: NSPoint(x: 96.5, y: 17))
        screen.move(to: NSPoint(x: 89, y: 17))
        screen.line(to: NSPoint(x: 104, y: 17))
        screen.lineCapStyle = .round
        screen.lineWidth = pixels < 32 ? 5 : 3
        screen.stroke()
        NSGraphicsContext.restoreGraphicsState()
        guard let png = surface.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        try png.write(to: directory.appendingPathComponent(name))
    }
}
