import AVFoundation

let source = AVURLAsset(url: URL(fileURLWithPath: CommandLine.arguments[1]))
let track = source.tracks(withMediaType: .video)[0]
let size = CGSize(width: 3840, height: 2160)
let scale = max(size.width / track.naturalSize.width, size.height / track.naturalSize.height)
let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
layer.setTransform(CGAffineTransform(scaleX: scale, y: scale), at: .zero)
let instruction = AVMutableVideoCompositionInstruction()
instruction.timeRange = CMTimeRange(start: .zero, duration: source.duration)
instruction.layerInstructions = [layer]
let composition = AVMutableVideoComposition()
composition.instructions = [instruction]
composition.frameDuration = CMTime(value: 1, timescale: 24)
composition.renderSize = size
let export = AVAssetExportSession(asset: source, presetName: AVAssetExportPreset3840x2160)!
export.outputURL = URL(fileURLWithPath: CommandLine.arguments[2])
export.outputFileType = .mp4
export.videoComposition = composition
let completion = DispatchSemaphore(value: 0)
export.exportAsynchronously { completion.signal() }
guard completion.wait(timeout: .now() + 90) == .success, export.status == .completed else {
    fatalError("4K fixture export failed")
}
