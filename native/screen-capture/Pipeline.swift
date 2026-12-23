import Foundation
import CoreImage
import Metal
import VideoToolbox
import Darwin

struct CaptureFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}
func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw CaptureFailure("\(operation): OSStatus \(status)") }
}

protocol Transport: AnyObject {
    func send(_ sample: CMSampleBuffer) throws
    func close() throws
}

// Build an Annex-B packet from an encoded H.264 sample, prepending SPS/PPS on keyframes.
// Shared by the file and pipe transports so both emit identical NAL structure.
func h264AnnexBPacket(_ sample: CMSampleBuffer) throws -> (Data, Bool) {
    guard let format = CMSampleBufferGetFormatDescription(sample), let block = CMSampleBufferGetDataBuffer(sample) else {
        throw CaptureFailure("Missing encoded H.264 sample")
    }
    var count = 0, headerLength: Int32 = 0
    try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil,
        parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &headerLength), "H.264 format")
    guard headerLength == 4 else { throw CaptureFailure("Unsupported H.264 NAL length") }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
    let length = CMBlockBufferGetDataLength(block)
    var packet = Data()
    packet.reserveCapacity(length + (keyframe ? 128 : 32))
    let startCode: [UInt8] = [0, 0, 0, 1]
    if keyframe {
        for index in 0..<count {
            var pointer: UnsafePointer<UInt8>?, size = 0
            try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil), "H.264 parameter set")
            guard let pointer else { throw CaptureFailure("Missing H.264 parameter set") }
            packet.append(contentsOf: startCode); packet.append(pointer, count: size)
        }
    }
    func appendNALs(_ base: UnsafePointer<UInt8>, _ total: Int) throws {
        var offset = 0
        while offset < total {
            guard offset + 4 <= total else { throw CaptureFailure("Truncated NAL length") }
            let size = (Int(base[offset]) << 24) | (Int(base[offset + 1]) << 16) | (Int(base[offset + 2]) << 8) | Int(base[offset + 3])
            offset += 4
            guard size > 0, size <= total - offset else { throw CaptureFailure("Invalid NAL size") }
            packet.append(contentsOf: startCode); packet.append(base + offset, count: size); offset += size
        }
    }
    var lengthAtOffset = 0, dataPointer: UnsafeMutablePointer<CChar>?
    if CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: &lengthAtOffset, totalLengthOut: nil, dataPointerOut: &dataPointer) == kCMBlockBufferNoErr,
       lengthAtOffset == length, let dataPointer {
        try dataPointer.withMemoryRebound(to: UInt8.self, capacity: length) { try appendNALs($0, length) }
    } else {
        var data = Data(count: length)
        try data.withUnsafeMutableBytes { bytes in
            try check(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!), "H.264 bytes")
        }
        try data.withUnsafeBytes { try appendNALs($0.bindMemory(to: UInt8.self).baseAddress!, length) }
    }
    return (packet, keyframe)
}

final class LocalFileTransport: Transport {
    private let handle: FileHandle
    private var closed = false
    private var packet = Data()
    init(path: String) throws {
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw CaptureFailure("Create output: errno \(errno)") }
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    func send(_ sample: CMSampleBuffer) throws {
        guard !closed, let format = CMSampleBufferGetFormatDescription(sample), let block = CMSampleBufferGetDataBuffer(sample) else {
            throw CaptureFailure("Missing encoded H.264 sample")
        }
        var count = 0, headerLength: Int32 = 0
        try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil,
            parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: &headerLength), "H.264 format")
        guard headerLength == 4 else { throw CaptureFailure("Unsupported H.264 NAL length") }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        let length = CMBlockBufferGetDataLength(block)
        packet.removeAll(keepingCapacity: true)
        packet.reserveCapacity(length + (keyframe ? 128 : 32))
        let startCode: [UInt8] = [0, 0, 0, 1]
        if keyframe {
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?, size = 0
                try check(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                    parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil), "H.264 parameter set")
                guard let pointer else { throw CaptureFailure("Missing H.264 parameter set") }
                packet.append(contentsOf: startCode); packet.append(pointer, count: size)
            }
        }
        func appendNALs(_ base: UnsafePointer<UInt8>, _ total: Int) throws {
            var offset = 0
            while offset < total {
                guard offset + 4 <= total else { throw CaptureFailure("Truncated NAL length") }
                let size = (Int(base[offset]) << 24) | (Int(base[offset + 1]) << 16) | (Int(base[offset + 2]) << 8) | Int(base[offset + 3])
                offset += 4
                guard size > 0, size <= total - offset else { throw CaptureFailure("Invalid NAL size") }
                packet.append(contentsOf: startCode); packet.append(base + offset, count: size); offset += size
            }
        }
        var lengthAtOffset = 0, dataPointer: UnsafeMutablePointer<CChar>?
        if CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: &lengthAtOffset, totalLengthOut: nil, dataPointerOut: &dataPointer) == kCMBlockBufferNoErr,
           lengthAtOffset == length, let dataPointer {
            try dataPointer.withMemoryRebound(to: UInt8.self, capacity: length) { try appendNALs($0, length) }
        } else {
            var data = Data(count: length)
            try data.withUnsafeMutableBytes { bytes in
                try check(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: bytes.baseAddress!), "H.264 bytes")
            }
            try data.withUnsafeBytes { try appendNALs($0.bindMemory(to: UInt8.self).baseAddress!, length) }
        }
        try handle.write(contentsOf: packet)
    }
    func close() throws {
        if !closed { closed = true; try handle.synchronize(); try handle.close() }
    }
}

struct PoolExhaustedError: Error {}

// Streams length-prefixed H.264 frames to file descriptor 3 (inherited at spawn), keeping
// the JSON status channel on stdout untouched. Frame layout:
//   [u32 big-endian payload size][u8 flags (bit 0 = keyframe)][Annex-B payload]
// The Electron main process parses these and relays them to the renderer.
final class PipeTransport: Transport {
    private let handle: FileHandle
    private var closed = false
    init() throws {
        guard fcntl(3, F_GETFL) != -1 else {
            throw CaptureFailure("Pipe transport requires an open file descriptor 3")
        }
        handle = FileHandle(fileDescriptor: 3, closeOnDealloc: true)
    }
    func send(_ sample: CMSampleBuffer) throws {
        guard !closed else { throw CaptureFailure("Transport closed") }
        let (packet, keyframe) = try h264AnnexBPacket(sample)
        var header = Data(capacity: 5)
        var size = UInt32(clamping: packet.count).bigEndian
        withUnsafeBytes(of: &size) { header.append(contentsOf: $0) }
        header.append(keyframe ? 1 : 0)
        var out = Data(capacity: header.count + packet.count)
        out.append(header)
        out.append(packet)
        try handle.write(contentsOf: out)
    }
    func close() throws {
        // fsync is meaningless on a pipe (EINVAL), so only mark closed. Writes are
        // unbuffered, and the descriptor is released on deallocation / process exit,
        // which is what gives the reader its end-of-stream.
        closed = true
    }
}

final class CompositeFrameRenderer {
    let context: CIContext
    let bounds: CGRect
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private let background: CIImage
    private var pool: CVPixelBufferPool?
    init(width: Int, height: Int) throws {
        guard let device = MTLCreateSystemDefaultDevice() else { throw CaptureFailure("Metal unavailable") }
        context = CIContext(mtlDevice: device, options: [.cacheIntermediates: false, .workingColorSpace: colorSpace])
        bounds = CGRect(x: 0, y: 0, width: width, height: height)
        background = CIImage(color: .black).cropped(to: bounds)
        try check(CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey: 3] as CFDictionary,
            [kCVPixelBufferWidthKey: width, kCVPixelBufferHeightKey: height, kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
             kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pool), "Pixel pool")
    }
    func render(_ layers: [CIImage?]) throws -> CVPixelBuffer {
        guard (1...4).contains(layers.count) else { throw CaptureFailure("Select one to four layers") }
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil, pool!, [kCVPixelBufferPoolAllocationThresholdKey: 6] as CFDictionary, &buffer)
        if status == kCVReturnWouldExceedAllocationThreshold { throw PoolExhaustedError() }
        try check(status, "Pixel buffer")
        var image = background
        let columns = layers.count == 1 ? 1 : 2, rows = layers.count > 2 ? 2 : 1
        let w = bounds.width / CGFloat(columns), h = bounds.height / CGFloat(rows)
        for (index, layer) in layers.enumerated() {
            guard let layer, !layer.extent.isEmpty, !layer.extent.isInfinite else { continue }
            // Aspect-fill (center crop): the layer covers the whole tile so no letterbox bars
            // ever appear at the sides or top/bottom, whatever the source aspect ratio is.
            // Overflow is clipped by the render bounds below.
            let scale = max(w / layer.extent.width, h / layer.extent.height)
            let x = CGFloat(index % columns) * w + (w - layer.extent.width * scale) / 2
            let y = bounds.height - CGFloat(index / columns + 1) * h + (h - layer.extent.height * scale) / 2
            let transform = CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x - layer.extent.minX * scale, ty: y - layer.extent.minY * scale)
            image = layer.transformed(by: transform).composited(over: image)
        }
        CVBufferSetAttachment(buffer!, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB, .shouldPropagate)
        CVBufferSetAttachment(buffer!, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, .shouldPropagate)
        context.render(image, to: buffer!, bounds: bounds, colorSpace: colorSpace)
        return buffer!
    }
    func writePNG(_ buffer: CVPixelBuffer, path: String) throws {
        // Exclusive creation preserves previous captures, even when a path is reused accidentally.
        guard let data = context.pngRepresentation(of: CIImage(cvPixelBuffer: buffer), format: .BGRA8, colorSpace: colorSpace) else {
            throw CaptureFailure("Encode PNG failed")
        }
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw CaptureFailure("Create PNG: errno \(errno)") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data); try handle.close()
    }
}

final class VideoEncoder {
    private var session: VTCompressionSession?
    private let transport: Transport
    private let lock = NSLock()
    private let outputQueue = DispatchQueue(label: "com.cemsarp.zoomtime.capture.transport")
    private var pending = 0, encoded = 0, dropped = 0
    private var failure: Error?
    private var latencyTotal = 0.0, latencyMax = 0.0
    private(set) var hardware = false
    var canAccept: Bool { lock.lock(); defer { lock.unlock() }; return pending < 3 }
    func noteDroppedFrame() { lock.lock(); dropped += 1; lock.unlock() }
    var statistics: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return ["encoded": encoded, "dropped": dropped, "pending": pending, "hardware": hardware,
                "meanEncodeMs": encoded == 0 ? 0 : latencyTotal / Double(encoded), "maxEncodeMs": latencyMax]
    }
    init(width: Int, height: Int, bitrate: Int = 4_000_000, transport: Transport) throws {
        self.transport = transport
        try check(VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
            encoderSpecification: [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &session), "Hardware H.264 create")
        do {
            for (key, value) in [(kVTCompressionPropertyKey_RealTime, true as CFTypeRef),
                (kVTCompressionPropertyKey_AllowFrameReordering, false as CFTypeRef),
                (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel as CFTypeRef),
                (kVTCompressionPropertyKey_AverageBitRate, bitrate as CFTypeRef),
                (kVTCompressionPropertyKey_ExpectedFrameRate, 30 as CFTypeRef),
                (kVTCompressionPropertyKey_MaxKeyFrameInterval, 60 as CFTypeRef)] {
                try check(VTSessionSetProperty(session!, key: key, value: value), "Encoder property \(key)")
            }
            try check(VTCompressionSessionPrepareToEncodeFrames(session!), "Encoder prepare")
            var value: Unmanaged<CFTypeRef>?
            try check(VTSessionCopyProperty(session!, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, allocator: nil, valueOut: &value), "Hardware encoder query")
            hardware = (value?.takeRetainedValue() as? Bool) == true
            guard hardware else { throw CaptureFailure("Encoder did not confirm hardware acceleration") }
        } catch { VTCompressionSessionInvalidate(session!); throw error }
    }
    func encode(_ buffer: CVPixelBuffer, time: CMTime) throws {
        lock.lock()
        if let failure { lock.unlock(); throw failure }
        guard pending < 3 else { dropped += 1; lock.unlock(); return }
        pending += 1; lock.unlock()
        let start = CFAbsoluteTimeGetCurrent()
        let status = VTCompressionSessionEncodeFrame(session!, imageBuffer: buffer, presentationTimeStamp: time,
            duration: CMTime(value: 1, timescale: 30), frameProperties: nil, infoFlagsOut: nil) { [self] status, flags, sample in
            outputQueue.async { [self] in
                defer { lock.lock(); pending -= 1; lock.unlock() }
                do {
                    try check(status, "H.264 callback")
                    if flags.contains(.frameDropped) { noteDroppedFrame(); return }
                    guard let sample else { throw CaptureFailure("Encoder returned no sample") }
                    try transport.send(sample)
                    let ms = (CFAbsoluteTimeGetCurrent() - start) * 1000
                    lock.lock(); encoded += 1; latencyTotal += ms; latencyMax = max(latencyMax, ms); lock.unlock()
                } catch { lock.lock(); failure = error; lock.unlock() }
            }
        }
        if status != noErr { lock.lock(); pending -= 1; lock.unlock(); try check(status, "H.264 submit") }
    }
    func finish() throws {
        guard let session else { return }
        let status = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session); self.session = nil
        try outputQueue.sync { try transport.close() }
        try check(status, "H.264 drain")
        lock.lock(); let finalFailure = failure; lock.unlock()
        if let finalFailure { throw finalFailure }
    }
    deinit { if let session { VTCompressionSessionInvalidate(session) } }
}
