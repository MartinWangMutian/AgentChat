// 画图标：两个重叠的气泡，和 Windows 版一致。用法：swift icon.swift <输出目录.iconset>
import AppKit

let out = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

func draw(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = context
    let c = context.cgContext
    // 坐标沿用 256×256、原点在左上角的画布
    c.translateBy(x: 0, y: CGFloat(px))
    c.scaleBy(x: CGFloat(px) / 256, y: -CGFloat(px) / 256)
    func bubble(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ tail: CGFloat, _ r: CGFloat, _ g: CGFloat, _ b: CGFloat) {
        c.setFillColor(red: r / 255, green: g / 255, blue: b / 255, alpha: 1)
        c.addPath(CGPath(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerWidth: 28, cornerHeight: 28, transform: nil))
        c.fillPath()
        c.addLines(between: [CGPoint(x: tail, y: y + h - 20), CGPoint(x: tail + 44, y: y + h - 20), CGPoint(x: tail, y: y + h + 32)])
        c.fillPath()
    }
    bubble(8, 20, 176, 128, 40, 0x00, 0x66, 0xcc)
    bubble(84, 92, 164, 116, 176, 0x70, 0xb9, 0xff)
    context.flushGraphics()
    return rep.representation(using: .png, properties: [:])!
}
for size in [16, 32, 128, 256, 512] {
    try draw(size).write(to: out.appendingPathComponent("icon_\(size)x\(size).png"))
    try draw(size * 2).write(to: out.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
