// Aspect probe: which SCStreamConfiguration combination delivers content without baked-in
// letterbox bars? Prints the sample-buffer pixel size for each (scalesToFit, preservesAspectRatio)
// combo against the primary display.
import Foundation
import ScreenCaptureKit
import CoreVideo

func probe(display: SCDisplay, scalesToFit: Bool, preservesAspectRatio: Bool) async -> String {
    let config = SCStreamConfiguration()
    config.width = 1280; config.height = 720
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
    config.queueDepth = 3; config.showsCursor = true
    config.capturesAudio = false
    config.scalesToFit = scalesToFit
    if #available(macOS 14.0, *) { config.preservesAspectRatio = preservesAspectRatio }
    let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    let sem = DispatchSemaphore(value: 0)
    final class Grab: NSObject, SCStreamOutput {
        let sem: DispatchSemaphore
        var size = "no-frame"
        init(_ sem: DispatchSemaphore) { self.sem = sem }
        func stream(_ s: SCStream, didOutputSampleBuffer b: CMSampleBuffer, of t: SCStreamOutputType) {
            guard t == .screen, size == "no-frame", let pb = CMSampleBufferGetImageBuffer(b) else { return }
            size = "\(CVPixelBufferGetWidth(pb))x\(CVPixelBufferGetHeight(pb))"
            sem.signal()
        }
    }
    let grab = Grab(sem)
    try? stream.addStreamOutput(grab, type: .screen, sampleHandlerQueue: DispatchQueue(label: "aspect.probe"))
    try? await stream.startCapture()
    _ = sem.wait(timeout: .now() + 3)
    try? await stream.stopCapture()
    return grab.size
}

let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
guard let display = content.displays.first else { print("no display"); exit(1) }
print("display pixels: \(display.width)x\(display.height)")
for scalesToFit in [true, false] {
    for preserves in [true, false] {
        let size = await probe(display: display, scalesToFit: scalesToFit, preservesAspectRatio: preserves)
        print("scalesToFit=\(scalesToFit) preservesAspectRatio=\(preserves) -> \(size)")
    }
}