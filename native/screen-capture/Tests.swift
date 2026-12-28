import Foundation
import CoreImage
import VideoToolbox

final class CheckingTransport: Transport {
    let file: LocalFileTransport
    var samples: [CMSampleBuffer] = []
    init(_ path: String) throws { file = try LocalFileTransport(path: path) }
    func send(_ sample: CMSampleBuffer) throws { try file.send(sample); samples.append(sample) }
    func close() throws { try file.close() }
}
final class MemoryTransport: Transport {
    var samples: [CMSampleBuffer] = []
    func send(_ sample: CMSampleBuffer) throws { samples.append(sample) }
    func close() throws {}
}
final class SlowTransport: Transport {
    var frames = 0
    func send(_ sample: CMSampleBuffer) throws { Thread.sleep(forTimeInterval: 0.05); frames += 1 }
    func close() throws {}
}
final class FailedTransport: Transport {
    func send(_ sample: CMSampleBuffer) throws { throw CaptureFailure("injected output failure") }
    func close() throws {}
}

@main struct Tests {
    static func main() throws {
        precondition(!allowedCaptureApplication("com.apple.FaceTime"))
        precondition(allowedCaptureApplication("com.cemsarp.zoomtime") && allowedCaptureApplication(nil))

        // Aspect-matched stream sizing preserves source aspect ratio, scales down to target, and respects cap.
        let s720 = aspectMatchedSize(sourceWidth: 3456, sourceHeight: 2234, targetWidth: 1280, targetHeight: 720)
        precondition(s720.0 == 1280 && s720.1 == 828 && s720.0 % 2 == 0 && s720.1 % 2 == 0, "720p Retina display should scale to 1280x828")
        let s480 = aspectMatchedSize(sourceWidth: 3456, sourceHeight: 2234, targetWidth: 854, targetHeight: 480)
        precondition(s480.0 == 854 && s480.1 == 552, "480p Retina display should scale to 854x552")
        let sSmall = aspectMatchedSize(sourceWidth: 1000, sourceHeight: 600, targetWidth: 1920, targetHeight: 1080)
        precondition(sSmall.0 == 1000 && sSmall.1 == 600, "small windows must not upscale in SCK")
        let sTall = aspectMatchedSize(sourceWidth: 800, sourceHeight: 4000, targetWidth: 1280, targetHeight: 720)
        precondition(sTall.1 == 2560 && sTall.0 == 512, "tall windows respect 2560 long-edge cap while keeping aspect")

        // Single-source aspectFitBox sizing: zero bars, zero cropped edges, even dimensions, no upscaling.
        let fit1610 = aspectFitBox(sourceWidth: 3456, sourceHeight: 2234, maxWidth: 2560, maxHeight: 1440)
        precondition(fit1610.0 == 2228 && fit1610.1 == 1440 && fit1610.0 % 2 == 0 && fit1610.1 % 2 == 0, "16:10 Retina fits 1440p at 2228x1440")
        let fitUltra = aspectFitBox(sourceWidth: 3440, sourceHeight: 1440, maxWidth: 2560, maxHeight: 1440)
        precondition(fitUltra.0 == 2560 && fitUltra.1 == 1072, "21:9 ultrawide fits 1440p at 2560x1072")
        let fitSmall = aspectFitBox(sourceWidth: 900, sourceHeight: 700, maxWidth: 2560, maxHeight: 1440)
        precondition(fitSmall.0 == 900 && fitSmall.1 == 700, "small windows stay 1:1 without upscaling")

        let path = CommandLine.arguments[1]
        let renderer = try CompositeFrameRenderer(width: 1280, height: 720)
        let red = CIImage(color: CIColor(red: 1, green: 0, blue: 0)).cropped(to: CGRect(x: 0, y: 0, width: 640, height: 720))
        let blue = CIImage(color: CIColor(red: 0, green: 0, blue: 1)).cropped(to: red.extent)
        let transport = try CheckingTransport(path)
        let encoder = try VideoEncoder(width: 1280, height: 720, transport: transport)
        let start = CFAbsoluteTimeGetCurrent()
        for index in 0..<120 {
            let buffer = try renderer.render([red, blue])
            if index == 0 {
                try renderer.writePNG(buffer, path: path + ".png")
                CVPixelBufferLockBaseAddress(buffer, .readOnly)
                let p = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
                let row = CVPixelBufferGetBytesPerRow(buffer)
                precondition(p[360 * row + 320 * 4 + 2] > 240, "left tile must be red")
                precondition(p[360 * row + 960 * 4] > 240, "right tile must be blue")
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            }
            while !encoder.canAccept { Thread.sleep(forTimeInterval: 0.001) }
            try encoder.encode(buffer, time: CMTime(value: Int64(index), timescale: 30))
        }
        // Aspect-fill regression: a wide single layer must cover the whole tile edge-to-edge on fixed-canvas mode.
        let wide = CIImage(color: CIColor(red: 0, green: 1, blue: 0)).cropped(to: CGRect(x: 0, y: 0, width: 1280, height: 400))
        let filled = try renderer.render([wide])
        CVPixelBufferLockBaseAddress(filled, .readOnly)
        let fp = CVPixelBufferGetBaseAddress(filled)!.assumingMemoryBound(to: UInt8.self)
        let frow = CVPixelBufferGetBytesPerRow(filled)
        precondition(fp[10 * frow + 640 * 4 + 1] > 200, "aspect-fill must cover the top edge")
        precondition(fp[710 * frow + 640 * 4 + 1] > 200, "aspect-fill must cover the bottom edge")
        CVPixelBufferUnlockBaseAddress(filled, .readOnly)
        try encoder.finish()

        // Static-screen deduplication (BGRA): identical rendered frames must match; even a 2x2 pixel change must differ.
        let filledCopy = try renderer.render([wide])
        precondition(CompositeFrameRenderer.buffersEqual(filled, filledCopy), "identical rendered frames must deduplicate")
        let changedDot = CIImage(color: CIColor(red: 1, green: 1, blue: 1)).cropped(to: CGRect(x: 640, y: 200, width: 2, height: 2))
        let withDot = try renderer.render([changedDot.composited(over: wide)])
        precondition(!CompositeFrameRenderer.buffersEqual(filled, withDot), "small UI/cursor change must not be deduplicated away")

        // NV12 direct pipe path: Metal -> NV12 -> buffersEqual -> DRM heuristic -> Hardware H.264 High encode/decode!
        let nv12Renderer = try CompositeFrameRenderer(width: 1114, height: 720, pixelFormat: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, aspectFill: false)
        let fullScene = CIImage(color: CIColor(red: 0.2, green: 0.6, blue: 0.9)).cropped(to: CGRect(x: 0, y: 0, width: 1114, height: 720))
        let nv12A = try nv12Renderer.render([fullScene])
        let nv12B = try nv12Renderer.render([fullScene])
        precondition(CVPixelBufferIsPlanar(nv12A), "pipe renderer must emit planar NV12")
        precondition(CompositeFrameRenderer.buffersEqual(nv12A, nv12B), "identical NV12 frames must deduplicate")
        let nv12Dot = CIImage(color: CIColor(red: 1, green: 1, blue: 1)).cropped(to: CGRect(x: 500, y: 360, width: 4, height: 4)).composited(over: fullScene)
        let nv12C = try nv12Renderer.render([nv12Dot])
        precondition(!CompositeFrameRenderer.buffersEqual(nv12A, nv12C), "NV12 pixel change must not deduplicate away")
        precondition(!CompositeFrameRenderer.detectSuspectedDrmBlackRegion(nv12A), "colorful video must not trigger DRM heuristic")

        // Stealth DRM black-region heuristic: bright browser border + flat black center video box = detected!
        let brightChrome = CIImage(color: CIColor(red: 0.85, green: 0.85, blue: 0.88)).cropped(to: CGRect(x: 0, y: 0, width: 1114, height: 720))
        let blackPlayer = CIImage(color: CIColor(red: 0, green: 0, blue: 0)).cropped(to: CGRect(x: 110, y: 70, width: 894, height: 580))
        let drmFrame = try nv12Renderer.render([blackPlayer.composited(over: brightChrome)])
        precondition(CompositeFrameRenderer.detectSuspectedDrmBlackRegion(drmFrame), "bright chrome + black inner video must trigger stealth DRM heuristic")
        let allBlack = try nv12Renderer.render([CIImage(color: .black).cropped(to: CGRect(x: 0, y: 0, width: 1114, height: 720))])
        precondition(!CompositeFrameRenderer.detectSuspectedDrmBlackRegion(allBlack), "solid black screen fade must not false-positive DRM")

        // Hardware H.264 low-latency Baseline profile + forceKeyframe on NV12 buffer
        let nv12Transport = MemoryTransport()
        let nv12Encoder = try VideoEncoder(width: 1114, height: 720, bitrate: 4_500_000, transport: nv12Transport, lowLatencyPipe: true, maxKeyFrameInterval: 300, maxKeyFrameDuration: 10.0)
        try nv12Encoder.encode(nv12A, time: CMTime(value: 0, timescale: 30), forceKeyframe: true)
        try nv12Encoder.encode(nv12C, time: CMTime(value: 1, timescale: 30), forceKeyframe: false)
        try nv12Encoder.encode(nv12A, time: CMTime(value: 2, timescale: 30), forceKeyframe: true)
        try nv12Encoder.finish()
        precondition(nv12Encoder.hardware && nv12Transport.samples.count == 3, "NV12 High profile hardware encoder must encode all 3 frames")
        let atts2 = CMSampleBufferGetSampleAttachmentsArray(nv12Transport.samples[2], createIfNecessary: false) as? [[CFString: Any]]
        let isKF2 = !(atts2?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        precondition(isKF2, "forceKeyframe must produce an IDR sync frame")

        // Real-time-safe PcmRingBuffer wraparound, overflow clamping & peak amplitude checks
        let ring = PcmRingBuffer(capacityFrames: 512, channels: 2)
        var drain = [Float](repeating: 0, count: 300 * 2)
        precondition(ring.tryWriteConverted(frames: 400) { f, c in c == 0 ? Float(f) * 0.001 : -0.25 } == 400)
        let peak1 = drain.withUnsafeMutableBufferPointer { ring.drain(frames: 300, into: $0.baseAddress!) }
        precondition(peak1 != nil && abs(peak1! - 0.299) < 0.01 && abs(drain[0] - 0.0) < 1e-6 && abs(drain[1] + 0.25) < 1e-6, "first ring drain must match stereo samples and peak")
        // Write across wraparound boundary (100 remaining + 400 new -> 500 <= 512)
        precondition(ring.tryWriteConverted(frames: 400) { _, c in c == 0 ? 0.5 : -0.75 } == 400)
        let peak2 = drain.withUnsafeMutableBufferPointer { ring.drain(frames: 300, into: $0.baseAddress!) }
        precondition(peak2 != nil && abs(peak2! - 0.75) < 1e-5, "wraparound drain must preserve peak amplitude")
        // Pure silence reports peak == 0
        ring.reset()
        precondition(ring.tryWriteConverted(frames: 300) { _, _ in 0.0 } == 300)
        let silentPeak = drain.withUnsafeMutableBufferPointer { ring.drain(frames: 300, into: $0.baseAddress!) }
        precondition(silentPeak == 0.0, "silent buffer must report 0 peak for silence gating")

        // Existing BGRA hardware decode check
        precondition(encoder.hardware, "hardware encoder required")
        precondition(transport.samples.count == 120, "every frame encoded")
        let sample = transport.samples[0]
        var decoder: VTDecompressionSession?
        try check(VTDecompressionSessionCreate(allocator: nil, formatDescription: CMSampleBufferGetFormatDescription(sample)!, decoderSpecification: nil,
            imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary,
            outputCallback: nil, decompressionSessionOut: &decoder), "decoder create")
        var decoded = false
        try check(VTDecompressionSessionDecodeFrame(decoder!, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
            precondition(status == noErr && image != nil, "decode must return pixels")
            CVPixelBufferLockBaseAddress(image!, .readOnly)
            let p = CVPixelBufferGetBaseAddress(image!)!.assumingMemoryBound(to: UInt8.self)
            let row = CVPixelBufferGetBytesPerRow(image!)
            precondition(p[360 * row + 320 * 4 + 2] > 200 && p[360 * row + 960 * 4] > 200, "encoded image retains both colors")
            CVPixelBufferUnlockBaseAddress(image!, .readOnly)
            decoded = true
        }, "decode")
        VTDecompressionSessionWaitForAsynchronousFrames(decoder!)
        VTDecompressionSessionInvalidate(decoder!)
        precondition(decoded)

        let slowTransport = SlowTransport()
        let slowEncoder = try VideoEncoder(width: 1280, height: 720, transport: slowTransport)
        let slowBuffer = try renderer.render([red, blue])
        for index in 0..<20 {
            if slowEncoder.canAccept { try slowEncoder.encode(slowBuffer, time: CMTime(value: Int64(index), timescale: 30)) }
            else { slowEncoder.noteDroppedFrame() }
        }
        try slowEncoder.finish()
        precondition((slowEncoder.statistics["dropped"] as! Int) > 0, "Backpressure must be reported")
        precondition(slowTransport.frames > 0 && slowTransport.frames <= 3, "Transport queue must remain bounded")
        let failedEncoder = try VideoEncoder(width: 1280, height: 720, transport: FailedTransport())
        try failedEncoder.encode(slowBuffer, time: .zero)
        do { try failedEncoder.finish(); preconditionFailure("Transport failure must propagate") }
        catch { precondition(error.localizedDescription == "injected output failure") }
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        precondition(data.starts(with: [0, 0, 0, 1]))
        do { _ = try LocalFileTransport(path: path); preconditionFailure("must not overwrite existing output") } catch {}
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        print("{\"test\":\"synthetic-composition-hardware-encode-decode\",\"frames\":120,\"nv12Verified\":true,\"drmHeuristicVerified\":true,\"hardware\":true,\"decodedColorsVerified\":true,\"seconds\":\(elapsed),\"fps\":\(120 / elapsed),\"bytes\":\(data.count)}")
    }
}
