// Draws Milo's app icon and writes an .iconset, which build.sh turns into .icns.
//
// Generated rather than shipped as a binary asset for a practical reason: an
// icon checked in as a PNG is a file nobody can edit without a design tool,
// whereas this is thirty lines anyone can change. It also means the icon cannot
// drift from the app's own palette — the colours below are the same ones the UI
// uses, read from one place.
//
// The mark is the memory graph: a few linked nodes. That is the thing the app
// actually is, and it reads at 32px, which most literal marks do not.

import AppKit
import Foundation

let bg      = NSColor(srgbRed: 0.055, green: 0.063, blue: 0.075, alpha: 1)   // #0e1013
let accent  = NSColor(srgbRed: 0.486, green: 0.769, blue: 1.0,   alpha: 1)   // #7cc4ff
let violet  = NSColor(srgbRed: 0.706, green: 0.549, blue: 1.0,   alpha: 1)   // #b48cff
let green   = NSColor(srgbRed: 0.306, green: 0.788, blue: 0.478, alpha: 1)   // #4ec97a
let amber   = NSColor(srgbRed: 0.961, green: 0.698, blue: 0.239, alpha: 1)   // #f5b23d

// Positions in a unit square, so the whole thing scales exactly.
struct Node { let x: CGFloat; let y: CGFloat; let r: CGFloat; let c: NSColor }
let nodes = [
  Node(x: 0.50, y: 0.62, r: 0.105, c: accent),   // the hub
  Node(x: 0.25, y: 0.76, r: 0.062, c: violet),
  Node(x: 0.76, y: 0.72, r: 0.068, c: green),
  Node(x: 0.31, y: 0.33, r: 0.058, c: amber),
  Node(x: 0.71, y: 0.30, r: 0.050, c: violet),
]
let edges = [(0, 1), (0, 2), (0, 3), (0, 4), (3, 4)]

func drawIcon(size: CGFloat) -> NSBitmapImageRep {
  let px = Int(size)
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
                             bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                             isPlanar: false, colorSpaceName: .deviceRGB,
                             bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let ctx = NSGraphicsContext.current!.cgContext
  ctx.setShouldAntialias(true)

  // macOS rounds the corners of a squircle mask itself on modern systems, but a
  // drawn radius is what makes it look right in the dock on every version.
  let inset = size * 0.055
  let rect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
  let path = NSBezierPath(roundedRect: rect, xRadius: size * 0.225, yRadius: size * 0.225)
  bg.setFill()
  path.fill()

  // A faint inner edge so the icon does not vanish against a dark dock.
  NSColor(white: 1, alpha: 0.10).setStroke()
  path.lineWidth = max(1, size * 0.006)
  path.stroke()

  let p = { (n: Node) -> CGPoint in
    CGPoint(x: rect.minX + n.x * rect.width, y: rect.minY + n.y * rect.height)
  }

  ctx.setLineCap(.round)
  for (a, b) in edges {
    ctx.setStrokeColor(NSColor(white: 1, alpha: 0.34).cgColor)
    ctx.setLineWidth(max(1, size * 0.017))
    ctx.move(to: p(nodes[a]))
    ctx.addLine(to: p(nodes[b]))
    ctx.strokePath()
  }
  for n in nodes {
    let c = p(n)
    let r = n.r * rect.width
    // A soft halo, so the nodes read as lit rather than as flat dots.
    ctx.setFillColor(n.c.withAlphaComponent(0.20).cgColor)
    ctx.fillEllipse(in: CGRect(x: c.x - r * 1.7, y: c.y - r * 1.7, width: r * 3.4, height: r * 3.4))
    ctx.setFillColor(n.c.cgColor)
    ctx.fillEllipse(in: CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2))
  }

  NSGraphicsContext.restoreGraphicsState()
  return rep
}

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "./Milo.iconset"
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

// The sizes iconutil requires. Missing one makes it refuse the whole set.
let wanted: [(Int, Int)] = [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2),
                            (256, 1), (256, 2), (512, 1), (512, 2)]
for (pt, scale) in wanted {
  let rep = drawIcon(size: CGFloat(pt * scale))
  guard let data = rep.representation(using: .png, properties: [:]) else { continue }
  let name = scale == 1 ? "icon_\(pt)x\(pt).png" : "icon_\(pt)x\(pt)@2x.png"
  try? data.write(to: URL(fileURLWithPath: "\(out)/\(name)"))
}
print("wrote \(out)")
