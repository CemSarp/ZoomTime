// Decode a self-contained Annex-B H.264 keyframe (SPS+PPS+IDR) and report whether the
// top-right corner contains the indigo privacy dot. Used to verify StatusIndicator
// exclusion end-to-end through the production pipe transport.
import Foundation
import CoreMedia
import VideoToolbox
import CoreImage
import ImageIO

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

// Parse Annex-B NAL units from a buffer.
func parseNALs(_ data: [UInt8]) -> [[UInt8]] {
    var nals: [[UInt8]] = []
    var start = -1
    var i = 0
    while i + 3 < data.count {
        if data[i] == 0 && data[i+1] == 0 && data[i+2] == 0 && data[i+3] == 1 {
            if start >= 0 { nals.append(Array(data[(start+4)..<i])) }
            start = i
            i += 4
        } else { i += 1 }
    }
    if start >= 0 { nals.append(Array(data[(start+4)...])) }
    return nals
}

let path = CommandLine.arguments[1]
let data = [UInt8](try Data(contentsOf: URL(fileURLWithPath: path)))
let nals = parseNALs(data)
var sps: [UInt8]?, pps: [UInt8]?, idr: [UInt8]?
for nal in nals {
    guard let first = nal.first else { continue }
    switch first & 0x1f {
    case 7: sps = nal
    case 8: pps = nal
    case 5: idr = nal
    default: break
    }
}
guard let sps, let pps, let idr else { fail("missing SPS/PPS/IDR") }

// Build the format description directly from the SPS/PPS NAL bytes.
var formatDesc: CMFormatDescription?
let fmtStatus: OSStatus = sps.withUnsafeBufferPointer { spsBuf in
    pps.withUnsafeBufferPointer { ppsBuf in
        var ptrs: [UnsafePointer<UInt8>] = [spsBuf.baseAddress!, ppsBuf.baseAddress!]
        var szs: [Int] = [spsBuf.count, ppsBuf.count]
        return ptrs.withUnsafeBufferPointer { ptrBuf in
            szs.withUnsafeBufferPointer { szBuf in
                CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: kCFAllocatorDefault,
                    parameterSetCount: 2,
                    parameterSetPointers: ptrBuf.baseAddress!,
                    parameterSetSizes: szBuf.baseAddress!,
                    nalUnitHeaderLength: 4,
                    formatDescriptionOut: &formatDesc)
            }
        }
    }
}
guard fmtStatus == noErr, let formatDesc else { fail("format description") }

var decoder: VTDecompressionSession?
guard VTDecompressionSessionCreate(
    allocator: kCFAllocatorDefault, formatDescription: formatDesc,
    decoderSpecification: nil,
    imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary,
    outputCallback: nil, decompressionSessionOut: &decoder) == noErr, let decoder else { fail("decoder create") }

// Build an AVCC (length-prefixed) sample buffer for the IDR NAL.
var avcc = Data()
var nalLen = UInt32(idr.count).bigEndian
withUnsafeBytes(of: &nalLen) { avcc.append(contentsOf: $0) }
avcc.append(contentsOf: idr)
var blockBuffer: CMBlockBuffer?
guard CMBlockBufferCreateWithMemoryBlock(
    allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: avcc.count,
    blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
    dataLength: avcc.count, flags: 0, blockBufferOut: &blockBuffer) == noErr, let blockBuffer else { fail("block buffer") }
guard CMBlockBufferReplaceDataBytes(with: [UInt8](avcc), blockBuffer: blockBuffer, offsetIntoDestination: 0, dataLength: avcc.count) == noErr else { fail("block data") }

var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 30), presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
var sampleSize = avcc.count
var sampleBuffer: CMSampleBuffer?
guard CMSampleBufferCreate(
    allocator: kCFAllocatorDefault, dataBuffer: blockBuffer, dataReady: true,
    makeDataReadyCallback: nil, refcon: nil, formatDescription: formatDesc,
    sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
    sampleSizeEntryCount: 1, sampleSizeArray: &sampleSize,
    sampleBufferOut: &sampleBuffer) == noErr, let sampleBuffer else { fail("sample buffer") }

var decodedBuffer: CVPixelBuffer?
var decoded = false
let status = VTDecompressionSessionDecodeFrame(decoder, sampleBuffer: sampleBuffer, flags: [], infoFlagsOut: nil) { s, _, image, _, _ in
    guard s == noErr, let image else { return }
    decodedBuffer = image
    decoded = true
}
guard status == noErr else { fail("decode status \(status)") }
VTDecompressionSessionWaitForAsynchronousFrames(decoder)
guard decoded, let buffer = decodedBuffer else { fail("no decoded image") }

// Optional: save the decoded frame as a PNG for visual inspection.
if CommandLine.arguments.count > 2 {
    let ci = CIImage(cvPixelBuffer: buffer)
    let context = CIContext()
    let extent = ci.extent
    if let cg = context.createCGImage(ci, from: extent) {
        let url = URL(fileURLWithPath: CommandLine.arguments[2])
        if let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) {
            CGImageDestinationAddImage(dest, cg, nil)
            CGImageDestinationFinalize(dest)
        }
    }
}

let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer)
let pixelFormat = CVPixelBufferGetPixelFormatType(buffer)
CVPixelBufferLockBaseAddress(buffer, .readOnly)
let base = CVPixelBufferGetBaseAddress(buffer)!
let row = CVPixelBufferGetBytesPerRow(buffer)
let ptr = base.assumingMemoryBound(to: UInt8.self)
// Scan the top-right corner for the indigo dot. Assume BGRA byte order.
var dotPixels = 0, mostSat = -1, mostSatPixel = [0, 0, 0]
var minX = Int.max, minY = Int.max, maxX = -1, maxY = -1
let x0 = Int(Double(w) * 0.6), y1 = max(1, Int(Double(h) * 0.2))
for y in 0..<y1 {
    for x in x0..<w {
        let o = y * row + x * 4
        let b = Int(ptr[o]), g = Int(ptr[o+1]), r = Int(ptr[o+2])
        let sat = max(r, g, b) - min(r, g, b)
        if sat > mostSat { mostSat = sat; mostSatPixel = [r, g, b] }
        if b > 150 && r < 130 && g < 130 && b - max(r, g) > 60 {
            dotPixels += 1
            if x < minX { minX = x }; if x > maxX { maxX = x }
            if y < minY { minY = y }; if y > maxY { maxY = y }
        }
    }
}
CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
VTDecompressionSessionInvalidate(decoder)

let result: [String: Any] = ["width": w, "height": h, "pixelFormat": Int(pixelFormat),
                             "dotPixels": dotPixels, "mostSaturated": mostSatPixel,
                             "maxSaturation": mostSat, "hasDot": dotPixels > 20,
                             "dotBBox": maxX >= 0 ? ["x0": minX, "y0": minY, "x1": maxX, "y1": maxY] : NSNull()]
guard let out = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) else { fail("json") }
FileHandle.standardOutput.write(out + Data([10]))
