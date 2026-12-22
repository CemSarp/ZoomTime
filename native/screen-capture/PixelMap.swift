// Sample RGBA pixels from a PNG on a grid; print a coarse luminance map.
import Foundation
import CoreGraphics
import ImageIO

let path = CommandLine.arguments[1]
guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { print("load fail"); exit(1) }
let w = img.width, h = img.height
let bpp = 4, bpr = bpp * w
var data = [UInt8](repeating: 0, count: bpr * h)
let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: bpr,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
print("size \(w)x\(h)")
let cols = 24, rows = 12
for r in 0..<rows {
    var line = ""
    for c in 0..<cols {
        let x = (c * 2 + 1) * w / (cols * 2)
        let y = (r * 2 + 1) * h / (rows * 2)
        let o = y * bpr + x * bpp
        let lum = (Int(data[o]) * 299 + Int(data[o + 1]) * 587 + Int(data[o + 2]) * 114) / 1000
        line += lum > 200 ? "#" : lum > 120 ? "+" : lum > 60 ? "=" : lum > 24 ? "-" : lum > 8 ? "." : " "
    }
    print(line)
}