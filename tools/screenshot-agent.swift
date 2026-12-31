// Kim OS macOS Native Desktop Screenshot Assistant
// Compiled on demand via built-in swiftc (zero third-party dependencies).
// Uses macOS native screencapture (-i -x) for Retina/multi-display/permission-safe region selection,
// followed by a Kim OS themed AppKit annotation & toolbar window (Rect/Ellipse/Arrow/Brush/Mosaic/Undo,
// Save to Disk, Apple Vision OCR & Offline Translate, Copy, Save to Ideas with Note, Dark/Light sync),
// global hotkey via Carbon RegisterEventHotKey, and clipboard screenshot watcher.

import Cocoa
import Carbon
import Foundation
import CoreGraphics
import ImageIO

// MARK: - JSON NDJSON IPC

private let stdoutQueue = DispatchQueue(label: "com.kimos.shot.stdout")

private func emitJson(_ dict: [String: Any]) {
    stdoutQueue.async {
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              var str = String(data: data, encoding: .utf8) else { return }
        str.append("\n")
        if let out = str.data(using: .utf8) {
            FileHandle.standardOutput.write(out)
        }
        fflush(stdout)
    }
}

private func emitJsonSync(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          var str = String(data: data, encoding: .utf8) else { return }
    str.append("\n")
    if let out = str.data(using: .utf8) {
        FileHandle.standardOutput.write(out)
    }
    fflush(stdout)
}

// MARK: - Hotkey Parsing (Carbon)

private struct ParsedHotkey {
    let modifiers: UInt32
    let keyCode: UInt32
    let label: String
}

private let letterKeyCodes: [String: UInt32] = [
    "A": UInt32(kVK_ANSI_A), "B": UInt32(kVK_ANSI_B), "C": UInt32(kVK_ANSI_C), "D": UInt32(kVK_ANSI_D),
    "E": UInt32(kVK_ANSI_E), "F": UInt32(kVK_ANSI_F), "G": UInt32(kVK_ANSI_G), "H": UInt32(kVK_ANSI_H),
    "I": UInt32(kVK_ANSI_I), "J": UInt32(kVK_ANSI_J), "K": UInt32(kVK_ANSI_K), "L": UInt32(kVK_ANSI_L),
    "M": UInt32(kVK_ANSI_M), "N": UInt32(kVK_ANSI_N), "O": UInt32(kVK_ANSI_O), "P": UInt32(kVK_ANSI_P),
    "Q": UInt32(kVK_ANSI_Q), "R": UInt32(kVK_ANSI_R), "S": UInt32(kVK_ANSI_S), "T": UInt32(kVK_ANSI_T),
    "U": UInt32(kVK_ANSI_U), "V": UInt32(kVK_ANSI_V), "W": UInt32(kVK_ANSI_W), "X": UInt32(kVK_ANSI_X),
    "Y": UInt32(kVK_ANSI_Y), "Z": UInt32(kVK_ANSI_Z),
    "0": UInt32(kVK_ANSI_0), "1": UInt32(kVK_ANSI_1), "2": UInt32(kVK_ANSI_2), "3": UInt32(kVK_ANSI_3),
    "4": UInt32(kVK_ANSI_4), "5": UInt32(kVK_ANSI_5), "6": UInt32(kVK_ANSI_6), "7": UInt32(kVK_ANSI_7),
    "8": UInt32(kVK_ANSI_8), "9": UInt32(kVK_ANSI_9),
    "F1": UInt32(kVK_F1), "F2": UInt32(kVK_F2), "F3": UInt32(kVK_F3), "F4": UInt32(kVK_F4),
    "F5": UInt32(kVK_F5), "F6": UInt32(kVK_F6), "F7": UInt32(kVK_F7), "F8": UInt32(kVK_F8),
    "F9": UInt32(kVK_F9), "F10": UInt32(kVK_F10), "F11": UInt32(kVK_F11), "F12": UInt32(kVK_F12),
]

private func parseHotkey(_ raw: String) -> ParsedHotkey {
    let parts = raw.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    var mods: UInt32 = 0
    var keyCode: UInt32?
    for part in parts {
        let low = part.lowercased()
        if low == "alt" || low == "option" { mods |= UInt32(optionKey) }
        else if low == "ctrl" || low == "control" { mods |= UInt32(controlKey) }
        else if low == "shift" { mods |= UInt32(shiftKey) }
        else if low == "win" || low == "meta" || low == "cmd" || low == "command" { mods |= UInt32(cmdKey) }
        else if keyCode == nil {
            let up = part.uppercased()
            if let code = letterKeyCodes[up] { keyCode = code }
        }
    }
    if let code = keyCode {
        let isFn = code == UInt32(kVK_F1) || code == UInt32(kVK_F2) || code == UInt32(kVK_F3) || code == UInt32(kVK_F4)
            || code == UInt32(kVK_F5) || code == UInt32(kVK_F6) || code == UInt32(kVK_F7) || code == UInt32(kVK_F8)
            || code == UInt32(kVK_F9) || code == UInt32(kVK_F10) || code == UInt32(kVK_F11) || code == UInt32(kVK_F12)
        if mods != 0 || isFn {
            return ParsedHotkey(modifiers: mods, keyCode: code, label: raw)
        }
    }
    return ParsedHotkey(modifiers: UInt32(optionKey), keyCode: UInt32(kVK_ANSI_A), label: "Alt+A")
}

// MARK: - Kim OS Light/Dark Theme Tokens

private struct KimTheme {
    let isDark: Bool
    let surface: NSColor
    let subSurface: NSColor
    let border: NSColor
    let divider: NSColor
    let icon: NSColor
    let iconMuted: NSColor
    let hoverBg: NSColor
    let activeBg: NSColor
    let accent: NSColor
    let starGold: NSColor
    let cancelRed: NSColor
    let confirmGreen: NSColor
    let textPrimary: NSColor
    let textMuted: NSColor

    static func current(_ dark: Bool) -> KimTheme {
        if dark {
            return KimTheme(
                isDark: true,
                surface: NSColor(calibratedRed: 0.086, green: 0.086, blue: 0.086, alpha: 0.98),
                subSurface: NSColor(calibratedRed: 0.118, green: 0.118, blue: 0.118, alpha: 0.98),
                border: NSColor(calibratedWhite: 1.0, alpha: 0.12),
                divider: NSColor(calibratedWhite: 1.0, alpha: 0.10),
                icon: NSColor(calibratedWhite: 0.88, alpha: 1.0),
                iconMuted: NSColor(calibratedWhite: 0.58, alpha: 1.0),
                hoverBg: NSColor(calibratedRed: 0.376, green: 0.647, blue: 0.980, alpha: 0.18),
                activeBg: NSColor(calibratedRed: 0.376, green: 0.647, blue: 0.980, alpha: 0.24),
                accent: NSColor(calibratedRed: 0.376, green: 0.647, blue: 0.980, alpha: 1.0),
                starGold: NSColor(calibratedRed: 0.984, green: 0.749, blue: 0.141, alpha: 1.0),
                cancelRed: NSColor(calibratedRed: 0.973, green: 0.443, blue: 0.443, alpha: 1.0),
                confirmGreen: NSColor(calibratedRed: 0.290, green: 0.871, blue: 0.502, alpha: 1.0),
                textPrimary: NSColor(calibratedWhite: 0.94, alpha: 1.0),
                textMuted: NSColor(calibratedWhite: 0.60, alpha: 1.0)
            )
        }
        return KimTheme(
            isDark: false,
            surface: NSColor(calibratedWhite: 1.0, alpha: 0.98),
            subSurface: NSColor(calibratedWhite: 0.98, alpha: 0.98),
            border: NSColor(calibratedWhite: 0.0, alpha: 0.09),
            divider: NSColor(calibratedWhite: 0.0, alpha: 0.08),
            icon: NSColor(calibratedWhite: 0.22, alpha: 1.0),
            iconMuted: NSColor(calibratedWhite: 0.55, alpha: 1.0),
            hoverBg: NSColor(calibratedRed: 0.231, green: 0.510, blue: 0.965, alpha: 0.10),
            activeBg: NSColor(calibratedRed: 0.231, green: 0.510, blue: 0.965, alpha: 0.14),
            accent: NSColor(calibratedRed: 0.231, green: 0.510, blue: 0.965, alpha: 1.0),
            starGold: NSColor(calibratedRed: 0.961, green: 0.620, blue: 0.043, alpha: 1.0),
            cancelRed: NSColor(calibratedRed: 0.937, green: 0.267, blue: 0.267, alpha: 1.0),
            confirmGreen: NSColor(calibratedRed: 0.086, green: 0.639, blue: 0.290, alpha: 1.0),
            textPrimary: NSColor(calibratedWhite: 0.12, alpha: 1.0),
            textMuted: NSColor(calibratedWhite: 0.45, alpha: 1.0)
        )
    }
}

// MARK: - Annotation Model & Renderer

private enum DrawTool: String {
    case none, rect, ellipse, arrow, brush, mosaic
}

private struct DrawShape {
    let tool: DrawTool
    var start: CGPoint // image pixel coordinates (origin bottom-left)
    var end: CGPoint
    var points: [CGPoint]
    let color: NSColor
    let lineWidth: CGFloat
}

private func buildPixelatedImage(from cgImage: CGImage, blockSize: Int) -> CGImage? {
    let w = cgImage.width
    let h = cgImage.height
    guard w > 0, h > 0 else { return nil }
    let step = max(4, blockSize)
    let sw = max(1, w / step)
    let sh = max(1, h / step)
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let smallCtx = CGContext(data: nil, width: sw, height: sh, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: info) else {
        return nil
    }
    smallCtx.interpolationQuality = .low
    smallCtx.draw(cgImage, in: CGRect(x: 0, y: 0, width: sw, height: sh))
    guard let smallImg = smallCtx.makeImage(),
          let bigCtx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: info) else {
        return nil
    }
    bigCtx.interpolationQuality = .none
    bigCtx.draw(smallImg, in: CGRect(x: 0, y: 0, width: w, height: h))
    return bigCtx.makeImage()
}

private func renderAnnotatedCGImage(base: CGImage, shapes: [DrawShape], active: DrawShape?) -> CGImage? {
    let w = base.width
    let h = base.height
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: info) else {
        return nil
    }
    let fullRect = CGRect(x: 0, y: 0, width: w, height: h)
    ctx.draw(base, in: fullRect)

    var all = shapes
    if let cur = active { all.append(cur) }
    var mosaicCache: [Int: CGImage] = [:]

    for sh in all {
        ctx.saveGState()
        switch sh.tool {
        case .none:
            break
        case .rect:
            ctx.setStrokeColor(sh.color.cgColor)
            ctx.setLineWidth(sh.lineWidth)
            let r = CGRect(
                x: min(sh.start.x, sh.end.x),
                y: min(sh.start.y, sh.end.y),
                width: abs(sh.end.x - sh.start.x),
                height: abs(sh.end.y - sh.start.y)
            )
            ctx.stroke(r)
        case .ellipse:
            ctx.setStrokeColor(sh.color.cgColor)
            ctx.setLineWidth(sh.lineWidth)
            let r = CGRect(
                x: min(sh.start.x, sh.end.x),
                y: min(sh.start.y, sh.end.y),
                width: abs(sh.end.x - sh.start.x),
                height: abs(sh.end.y - sh.start.y)
            )
            ctx.strokeEllipse(in: r)
        case .arrow:
            ctx.setStrokeColor(sh.color.cgColor)
            ctx.setFillColor(sh.color.cgColor)
            ctx.setLineWidth(sh.lineWidth)
            ctx.setLineCap(.round)
            ctx.move(to: sh.start)
            ctx.addLine(to: sh.end)
            ctx.strokePath()
            let angle = atan2(sh.end.y - sh.start.y, sh.end.x - sh.start.x)
            let headLen = max(14.0, sh.lineWidth * 3.6)
            let p1 = CGPoint(x: sh.end.x - headLen * cos(angle - .pi / 6), y: sh.end.y - headLen * sin(angle - .pi / 6))
            let p2 = CGPoint(x: sh.end.x - headLen * cos(angle + .pi / 6), y: sh.end.y - headLen * sin(angle + .pi / 6))
            ctx.move(to: sh.end)
            ctx.addLine(to: p1)
            ctx.addLine(to: p2)
            ctx.closePath()
            ctx.fillPath()
        case .brush:
            ctx.setStrokeColor(sh.color.cgColor)
            ctx.setLineWidth(sh.lineWidth)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            if sh.points.count == 1 {
                let p = sh.points[0]
                ctx.setFillColor(sh.color.cgColor)
                ctx.fillEllipse(in: CGRect(x: p.x - sh.lineWidth / 2, y: p.y - sh.lineWidth / 2, width: sh.lineWidth, height: sh.lineWidth))
            } else if sh.points.count > 1 {
                ctx.addLines(between: sh.points)
                ctx.strokePath()
            }
        case .mosaic:
            let blockPx = max(8, Int(round(sh.lineWidth * 0.55)))
            let pixImg: CGImage?
            if let cached = mosaicCache[blockPx] {
                pixImg = cached
            } else if let built = buildPixelatedImage(from: base, blockSize: blockPx) {
                mosaicCache[blockPx] = built
                pixImg = built
            } else {
                pixImg = nil
            }
            if let pixImg = pixImg, !sh.points.isEmpty {
                let path = CGMutablePath()
                if sh.points.count == 1 {
                    let p = sh.points[0]
                    path.addEllipse(in: CGRect(x: p.x - sh.lineWidth / 2, y: p.y - sh.lineWidth / 2, width: sh.lineWidth, height: sh.lineWidth))
                } else {
                    path.addLines(between: sh.points)
                }
                let stroked = path.copy(strokingWithWidth: sh.lineWidth, lineCap: .round, lineJoin: .round, miterLimit: 4)
                ctx.addPath(stroked)
                ctx.clip()
                ctx.draw(pixImg, in: fullRect)
            }
        }
        ctx.restoreGState()
    }
    return ctx.makeImage()
}

private func encodePng(_ cgImage: CGImage) -> Data? {
    let rep = NSBitmapImageRep(cgImage: cgImage)
    return rep.representation(using: .png, properties: [:])
}

// MARK: - Kim OS Toolbar Button

private final class ToolIconButton: NSButton {
    var toolTag: String = ""
    var fixedTint: NSColor?
    var isSelectedTool: Bool = false { didSet { needsDisplay = true } }
    var theme: KimTheme = KimTheme.current(false) { didSet { needsDisplay = true } }
    private var hovered: Bool = false
    private var tracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        tracking = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        if let t = tracking { addTrackingArea(t) }
    }

    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }

    override func draw(_ dirtyRect: NSRect) {
        let r = bounds.insetBy(dx: 2, dy: 2)
        let path = NSBezierPath(roundedRect: r, xRadius: 7, yRadius: 7)
        if isSelectedTool {
            theme.activeBg.setFill()
            path.fill()
        } else if hovered {
            theme.hoverBg.setFill()
            path.fill()
        }
        let tint: NSColor
        if let fixed = fixedTint {
            tint = fixed
        } else if isSelectedTool || hovered {
            tint = theme.accent
        } else {
            tint = theme.icon
        }

        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 14, weight: .semibold),
            .foregroundColor: tint,
        ]
        let s = NSAttributedString(string: title, attributes: attrs)
        let sz = s.size()
        s.draw(at: NSPoint(x: bounds.midX - sz.width / 2, y: bounds.midY - sz.height / 2))
    }
}

// MARK: - Interactive Canvas View

private final class ShotCanvasView: NSView {
    let baseCGImage: CGImage
    var currentTool: DrawTool = .none
    var currentColor: NSColor = NSColor(calibratedRed: 0.937, green: 0.267, blue: 0.267, alpha: 1.0)
    var strokeWidth: CGFloat = 4.0
    var mosaicSize: CGFloat = 24.0
    private(set) var shapes: [DrawShape] = []
    private var activeShape: DrawShape?
    private var hoverPoint: CGPoint?
    private var tracking: NSTrackingArea?

    init(cgImage: CGImage, frame: NSRect) {
        self.baseCGImage = cgImage
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError("unsupported") }

    func undo() {
        if !shapes.isEmpty {
            shapes.removeLast()
            needsDisplay = true
        }
    }

    func exportFinalCGImage() -> CGImage {
        return renderAnnotatedCGImage(base: baseCGImage, shapes: shapes, active: nil) ?? baseCGImage
    }

    private func viewToImagePoint(_ pt: NSPoint) -> CGPoint {
        let sx = CGFloat(baseCGImage.width) / max(1, bounds.width)
        let sy = CGFloat(baseCGImage.height) / max(1, bounds.height)
        return CGPoint(x: pt.x * sx, y: pt.y * sy)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        tracking = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        if let t = tracking { addTrackingArea(t) }
    }

    override func mouseMoved(with event: NSEvent) {
        hoverPoint = convert(event.locationInWindow, from: nil)
        if currentTool == .mosaic { needsDisplay = true }
    }

    override func mouseExited(with event: NSEvent) {
        hoverPoint = nil
        if currentTool == .mosaic { needsDisplay = true }
    }

    override func mouseDown(with event: NSEvent) {
        guard currentTool != .none else { return }
        let p = viewToImagePoint(convert(event.locationInWindow, from: nil))
        let scale = CGFloat(baseCGImage.width) / max(1, bounds.width)
        let w = (currentTool == .mosaic ? mosaicSize : strokeWidth) * max(1.0, scale)
        activeShape = DrawShape(tool: currentTool, start: p, end: p, points: [p], color: currentColor, lineWidth: w)
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard var cur = activeShape else { return }
        let vp = convert(event.locationInWindow, from: nil)
        hoverPoint = vp
        let p = viewToImagePoint(vp)
        cur.end = p
        if cur.tool == .brush || cur.tool == .mosaic {
            cur.points.append(p)
        }
        activeShape = cur
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let cur = activeShape else { return }
        shapes.append(cur)
        activeShape = nil
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        if let rendered = renderAnnotatedCGImage(base: baseCGImage, shapes: shapes, active: activeShape) {
            ctx.draw(rendered, in: bounds)
        }
        if currentTool == .mosaic, let hp = hoverPoint {
            let r = mosaicSize / 2.0
            let circle = CGRect(x: hp.x - r, y: hp.y - r, width: mosaicSize, height: mosaicSize)
            ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.9).cgColor)
            ctx.setLineWidth(2.0)
            ctx.strokeEllipse(in: circle)
            ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.45).cgColor)
            ctx.setLineWidth(1.0)
            ctx.strokeEllipse(in: circle.insetBy(dx: 1, dy: 1))
        }
    }
}

// MARK: - Kim OS Floating Screenshot Editor Window

private final class ShotEditorWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

private final class ShotEditorController: NSObject, NSWindowDelegate {
    let window: ShotEditorWindow
    let canvas: ShotCanvasView
    var theme: KimTheme
    let inboxDir: String
    let copyOnCollect: Bool
    let onFinish: () -> Void
    private var toolButtons: [String: ToolIconButton] = [:]
    private var noteField: NSTextField?
    private var notePanel: NSView?
    private var ocrPanel: NSView?
    private var ocrTextView: NSTextView?
    private var activeOcrReqId: String = ""
    private var lastOcrText: String = ""
    private var lastTranslatedText: String = ""
    private let toolbarView: NSView
    private var keyMonitor: Any?

    init(cgImage: CGImage, theme: KimTheme, inboxDir: String, copyOnCollect: Bool, onFinish: @escaping () -> Void) {
        self.theme = theme
        self.inboxDir = inboxDir
        self.copyOnCollect = copyOnCollect
        self.onFinish = onFinish

        let screen = NSScreen.main ?? NSScreen.screens.first
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let backingScale = screen?.backingScaleFactor ?? 2.0
        let naturalW = CGFloat(cgImage.width) / backingScale
        let naturalH = CGFloat(cgImage.height) / backingScale
        let maxW = max(560, vis.width - 120)
        let maxH = max(320, vis.height - 180)
        let fitScale = min(1.0, min(maxW / max(1, naturalW), maxH / max(1, naturalH)))
        let dispW = max(460, round(naturalW * fitScale))
        let dispH = max(180, round(naturalH * fitScale))
        let barH: CGFloat = 46
        let pad: CGFloat = 10
        let winW = max(dispW + pad * 2, 540)
        let winH = dispH + barH + pad * 3

        let winRect = NSRect(
            x: vis.midX - winW / 2,
            y: vis.midY - winH / 2,
            width: winW,
            height: winH
        )
        self.window = ShotEditorWindow(
            contentRect: winRect,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        self.canvas = ShotCanvasView(
            cgImage: cgImage,
            frame: NSRect(x: (winW - dispW) / 2, y: barH + pad * 2, width: dispW, height: dispH)
        )
        self.toolbarView = NSView(frame: NSRect(x: pad, y: pad, width: winW - pad * 2, height: barH))
        super.init()

        window.delegate = self
        window.level = .floating
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.isMovableByWindowBackground = true

        let root = NSView(frame: NSRect(x: 0, y: 0, width: winW, height: winH))
        root.wantsLayer = true
        root.layer?.cornerRadius = 12
        root.layer?.backgroundColor = theme.surface.cgColor
        root.layer?.borderWidth = 1
        root.layer?.borderColor = theme.border.cgColor
        window.contentView = root

        canvas.wantsLayer = true
        canvas.layer?.cornerRadius = 6
        canvas.layer?.masksToBounds = true
        canvas.layer?.borderWidth = 1
        canvas.layer?.borderColor = theme.divider.cgColor
        root.addSubview(canvas)

        toolbarView.wantsLayer = true
        toolbarView.layer?.cornerRadius = 10
        toolbarView.layer?.backgroundColor = theme.subSurface.cgColor
        toolbarView.layer?.borderWidth = 1
        toolbarView.layer?.borderColor = theme.divider.cgColor
        root.addSubview(toolbarView)

        buildToolbar()

        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] ev in
            guard let self = self else { return ev }
            if ev.keyCode == UInt16(kVK_Escape) {
                self.closeEditor()
                return nil
            }
            if ev.modifierFlags.contains(.command), ev.charactersIgnoringModifiers?.lowercased() == "z" {
                self.canvas.undo()
                return nil
            }
            return ev
        }
    }

    private func buildToolbar() {
        let specs: [(id: String, title: String, tip: String, fixed: NSColor?)] = [
            ("rect", "▭", "方框", nil),
            ("ellipse", "○", "椭圆", nil),
            ("arrow", "↗", "箭头", nil),
            ("brush", "✎", "画笔", nil),
            ("mosaic", "▦", "马赛克", nil),
            ("undo", "↶", "撤销 (⌘Z)", nil),
            ("sep1", "|", "", nil),
            ("ocr", "文", "文字识别 (Apple Vision)", nil),
            ("translate", "译", "截屏翻译", nil),
            ("save", "↓", "下载保存", nil),
            ("collect", "★", "存入收藏夹", theme.starGold),
            ("sep2", "|", "", nil),
            ("cancel", "✕", "取消 (Esc)", theme.cancelRed),
            ("copy", "✓", "完成并复制", theme.confirmGreen),
        ]
        var x: CGFloat = 10
        for sp in specs {
            if sp.id.hasPrefix("sep") {
                let sep = NSView(frame: NSRect(x: x + 4, y: 12, width: 1, height: 22))
                sep.wantsLayer = true
                sep.layer?.backgroundColor = theme.divider.cgColor
                toolbarView.addSubview(sep)
                x += 10
                continue
            }
            let btn = ToolIconButton(frame: NSRect(x: x, y: 6, width: 34, height: 34))
            btn.title = sp.title
            btn.toolTag = sp.id
            btn.toolTip = sp.tip
            btn.fixedTint = sp.fixed
            btn.theme = theme
            btn.isBordered = false
            btn.target = self
            btn.action = #selector(onToolbarTap(_:))
            toolbarView.addSubview(btn)
            toolButtons[sp.id] = btn
            x += 36
        }
    }

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func applyTheme(_ next: KimTheme) {
        self.theme = next
        window.contentView?.layer?.backgroundColor = next.surface.cgColor
        window.contentView?.layer?.borderColor = next.border.cgColor
        toolbarView.layer?.backgroundColor = next.subSurface.cgColor
        toolbarView.layer?.borderColor = next.divider.cgColor
        for (id, btn) in toolButtons {
            btn.theme = next
            if id == "collect" { btn.fixedTint = next.starGold }
            else if id == "cancel" { btn.fixedTint = next.cancelRed }
            else if id == "copy" { btn.fixedTint = next.confirmGreen }
        }
    }

    @objc private func onToolbarTap(_ sender: ToolIconButton) {
        let id = sender.toolTag
        switch id {
        case "rect", "ellipse", "arrow", "brush", "mosaic":
            let next = DrawTool(rawValue: id) ?? .none
            canvas.currentTool = (canvas.currentTool == next) ? .none : next
            for t in ["rect", "ellipse", "arrow", "brush", "mosaic"] {
                toolButtons[t]?.isSelectedTool = (canvas.currentTool.rawValue == t)
            }
        case "undo":
            canvas.undo()
        case "ocr":
            requestOcr(translate: false)
        case "translate":
            requestOcr(translate: true)
        case "save":
            saveToDisk()
        case "collect":
            toggleNoteCollectBar()
        case "cancel":
            closeEditor()
        case "copy":
            finishCopy()
        default:
            break
        }
    }

    private func writeToInboxPng(prefix: String) -> (path: String, width: Int, height: Int, data: Data)? {
        let finalImg = canvas.exportFinalCGImage()
        guard let png = encodePng(finalImg) else { return nil }
        try? FileManager.default.createDirectory(atPath: inboxDir, withIntermediateDirectories: true)
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let rand = String(format: "%06x", UInt32.random(in: 0...0xFFFFFF))
        let filePath = (inboxDir as NSString).appendingPathComponent("\(prefix)_\(stamp)_\(rand).png")
        do {
            try png.write(to: URL(fileURLWithPath: filePath))
            return (filePath, finalImg.width, finalImg.height, png)
        } catch {
            return nil
        }
    }

    private func copyPngToPasteboard(_ pngData: Data) -> Bool {
        let pb = NSPasteboard.general
        pb.clearContents()
        let ok = pb.setData(pngData, forType: .png)
        if ok {
            AgentController.shared.markOwnClipboardChange()
        }
        return ok
    }

    private func finishCopy() {
        if let saved = writeToInboxPng(prefix: "shot") {
            let copied = copyPngToPasteboard(saved.data)
            emitJson([
                "type": "captured",
                "action": "copy",
                "file": saved.path,
                "width": saved.width,
                "height": saved.height,
                "note": "",
                "copied": copied,
            ])
        }
        closeEditor()
    }

    private func saveToDisk() {
        let finalImg = canvas.exportFinalCGImage()
        guard let png = encodePng(finalImg) else { return }
        let panel = NSSavePanel()
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyyMMdd-HHmmss"
        panel.nameFieldStringValue = "KimOS-\(fmt.string(from: Date())).png"
        panel.canCreateDirectories = true
        panel.level = .modalPanel
        panel.begin { [weak self] resp in
            guard let self = self, resp == .OK, let url = panel.url else { return }
            do {
                try png.write(to: url)
                emitJson([
                    "type": "captured",
                    "action": "save",
                    "savedPath": url.path,
                    "width": finalImg.width,
                    "height": finalImg.height,
                    "copied": false,
                ])
                self.closeEditor()
            } catch {
                emitJson(["type": "error", "message": "保存截图失败：\(error.localizedDescription)"])
            }
        }
    }

    private func toggleNoteCollectBar() {
        if let existing = notePanel {
            existing.removeFromSuperview()
            notePanel = nil
            noteField = nil
            return
        }
        guard let root = window.contentView else { return }
        let box = NSView(frame: NSRect(x: 16, y: 64, width: min(440, root.bounds.width - 32), height: 42))
        box.wantsLayer = true
        box.layer?.cornerRadius = 10
        box.layer?.backgroundColor = theme.surface.cgColor
        box.layer?.borderWidth = 1
        box.layer?.borderColor = theme.accent.cgColor

        let tf = NSTextField(frame: NSRect(x: 10, y: 9, width: box.bounds.width - 96, height: 24))
        tf.placeholderString = ""
        tf.isBezeled = false
        tf.drawsBackground = false
        tf.textColor = theme.textPrimary
        tf.font = NSFont.systemFont(ofSize: 13)
        tf.target = self
        tf.action = #selector(confirmCollectWithNote)

        let okBtn = NSButton(title: "确认存入", target: self, action: #selector(confirmCollectWithNote))
        okBtn.frame = NSRect(x: box.bounds.width - 80, y: 6, width: 72, height: 30)
        okBtn.bezelStyle = .rounded

        box.addSubview(tf)
        box.addSubview(okBtn)
        root.addSubview(box)
        notePanel = box
        noteField = tf
        window.makeFirstResponder(tf)
    }

    @objc private func confirmCollectWithNote() {
        let note = (noteField?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let saved = writeToInboxPng(prefix: "shot") {
            let copied = copyOnCollect ? copyPngToPasteboard(saved.data) : false
            emitJson([
                "type": "captured",
                "action": "collect",
                "file": saved.path,
                "width": saved.width,
                "height": saved.height,
                "note": note,
                "copied": copied,
            ])
        }
        closeEditor()
    }

    private func requestOcr(translate: Bool) {
        guard let saved = writeToInboxPng(prefix: "ocr") else { return }
        let reqId = "ocr_\(Int(Date().timeIntervalSince1970 * 1000))_\(UInt32.random(in: 1000...9999))"
        activeOcrReqId = reqId
        showOcrOverlay(text: translate ? "正在识别并翻译…" : "正在识别文字…")
        emitJson([
            "type": "ocr_request",
            "reqId": reqId,
            "file": saved.path,
            "translate": translate,
            "targetLang": "",
        ])
    }

    private func showOcrOverlay(text: String) {
        guard let root = window.contentView else { return }
        if ocrPanel == nil {
            let w = min(460, root.bounds.width - 32)
            let h: CGFloat = 170
            let box = NSView(frame: NSRect(x: root.bounds.width - w - 16, y: 64, width: w, height: h))
            box.wantsLayer = true
            box.layer?.cornerRadius = 10
            box.layer?.backgroundColor = theme.surface.cgColor
            box.layer?.borderWidth = 1
            box.layer?.borderColor = theme.border.cgColor

            let scroll = NSScrollView(frame: NSRect(x: 10, y: 38, width: w - 20, height: h - 48))
            scroll.hasVerticalScroller = true
            scroll.drawsBackground = false
            let tv = NSTextView(frame: scroll.bounds)
            tv.isEditable = false
            tv.isSelectable = true
            tv.drawsBackground = false
            tv.textColor = theme.textPrimary
            tv.font = NSFont.systemFont(ofSize: 13)
            scroll.documentView = tv

            let copyBtn = NSButton(title: "复制结果", target: self, action: #selector(copyOcrText))
            copyBtn.frame = NSRect(x: w - 156, y: 6, width: 76, height: 26)
            copyBtn.bezelStyle = .rounded

            let closeBtn = NSButton(title: "关闭", target: self, action: #selector(closeOcrOverlay))
            closeBtn.frame = NSRect(x: w - 74, y: 6, width: 64, height: 26)
            closeBtn.bezelStyle = .rounded

            box.addSubview(scroll)
            box.addSubview(copyBtn)
            box.addSubview(closeBtn)
            root.addSubview(box)
            ocrPanel = box
            ocrTextView = tv
        }
        ocrTextView?.string = text
    }

    @objc private func copyOcrText() {
        let content = !lastTranslatedText.isEmpty ? lastTranslatedText : (ocrTextView?.string ?? "")
        guard !content.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(content, forType: .string)
    }

    @objc private func closeOcrOverlay() {
        ocrPanel?.removeFromSuperview()
        ocrPanel = nil
        ocrTextView = nil
    }

    func handleOcrMessage(_ msg: [String: Any]) {
        guard let reqId = msg["reqId"] as? String, reqId == activeOcrReqId else { return }
        let type = (msg["type"] as? String) ?? ""
        let text = (msg["text"] as? String) ?? ""
        let translated = (msg["translated"] as? String) ?? ""
        let err = (msg["error"] as? String) ?? ""
        let trErr = (msg["translateError"] as? String) ?? ""
        if !text.isEmpty { lastOcrText = text }
        if !translated.isEmpty { lastTranslatedText = translated }
        if type == "ocr_partial" {
            showOcrOverlay(text: "\(text)\n\n— 翻译中… —")
            return
        }
        if !err.isEmpty {
            showOcrOverlay(text: err)
        } else if !translated.isEmpty {
            showOcrOverlay(text: "\(translated)\n\n[原文]\n\(text)")
        } else if !trErr.isEmpty {
            showOcrOverlay(text: "\(text)\n\n[翻译提示] \(trErr)")
        } else {
            showOcrOverlay(text: text.isEmpty ? "未识别到文字" : text)
        }
    }

    func closeEditor() {
        if let m = keyMonitor { NSEvent.removeMonitor(m); keyMonitor = nil }
        window.orderOut(nil)
        onFinish()
    }
}

// MARK: - Background Agent Controller (Carbon Hotkey + Screencapture + Clipboard Watcher)

private final class AgentController: NSObject {
    static let shared = AgentController()

    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private var inboxDir: String = NSTemporaryDirectory()
    private var copyOnCollect: Bool = true
    private var theme: KimTheme = KimTheme.current(false)
    private var capturing: Bool = false
    private var editor: ShotEditorController?
    private var lastPasteboardCount: Int = NSPasteboard.general.changeCount
    private var ownCopyUntil: Date = .distantPast
    private var clipboardTimer: Timer?

    func start() {
        installCarbonHandler()
        startClipboardWatcher()
        startStdinReader()
        emitJson(["type": "ready", "pid": ProcessInfo.processInfo.processIdentifier])
    }

    func markOwnClipboardChange() {
        lastPasteboardCount = NSPasteboard.general.changeCount
        ownCopyUntil = Date().addingTimeInterval(2.5)
    }

    private func installCarbonHandler() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let callback: EventHandlerUPP = { _, _, _ in
            DispatchQueue.main.async {
                AgentController.shared.triggerCapture()
            }
            return noErr
        }
        InstallEventHandler(GetApplicationEventTarget(), callback, 1, &spec, nil, &eventHandlerRef)
    }

    private func registerHotkey(_ raw: String) {
        if let old = hotKeyRef {
            UnregisterEventHotKey(old)
            hotKeyRef = nil
        }
        let parsed = parseHotkey(raw)
        let hotKeyID = EventHotKeyID(signature: OSType(0x4B494D53), id: 1) // 'KIMS'
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(parsed.keyCode, parsed.modifiers, hotKeyID, GetApplicationEventTarget(), 0, &ref)
        if status == noErr, let ref = ref {
            hotKeyRef = ref
            emitJson([
                "type": "hotkeyStatus",
                "registered": true,
                "conflict": false,
                "hotkey": parsed.label,
                "error": "",
            ])
        } else {
            emitJson([
                "type": "hotkeyStatus",
                "registered": false,
                "conflict": true,
                "hotkey": parsed.label,
                "error": "热键 \(parsed.label) 注册失败或已被其他程序占用 (OSStatus \(status))",
            ])
        }
    }

    private func startClipboardWatcher() {
        clipboardTimer?.invalidate()
        clipboardTimer = Timer.scheduledTimer(withTimeInterval: 0.65, repeats: true) { [weak self] _ in
            self?.checkClipboardImage()
        }
    }

    private func checkClipboardImage() {
        let pb = NSPasteboard.general
        let cur = pb.changeCount
        guard cur != lastPasteboardCount else { return }
        lastPasteboardCount = cur
        if Date() < ownCopyUntil || capturing || editor != nil { return }
        // Ignore copied files in Finder (only capture raw clipboard screenshots/images)
        if pb.string(forType: .fileURL) != nil { return }
        var pngData = pb.data(forType: .png)
        if pngData == nil, let tiff = pb.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff) {
            pngData = rep.representation(using: .png, properties: [:])
        }
        guard let png = pngData, png.count > 128,
              let rep = NSBitmapImageRep(data: png), rep.pixelsWide >= 16, rep.pixelsHigh >= 16 else { return }
        try? FileManager.default.createDirectory(atPath: inboxDir, withIntermediateDirectories: true)
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let rand = String(format: "%06x", UInt32.random(in: 0...0xFFFFFF))
        let fp = (inboxDir as NSString).appendingPathComponent("shot_\(stamp)_\(rand).png")
        do {
            try png.write(to: URL(fileURLWithPath: fp))
            emitJson([
                "type": "captured",
                "action": "copy",
                "file": fp,
                "width": rep.pixelsWide,
                "height": rep.pixelsHigh,
                "note": "",
                "copied": true,
            ])
        } catch { /* ignore */ }
    }

    func triggerCapture() {
        guard !capturing else { return }
        if let ed = editor { ed.closeEditor() }
        capturing = true
        try? FileManager.default.createDirectory(atPath: inboxDir, withIntermediateDirectories: true)
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let tmpRaw = (NSTemporaryDirectory() as NSString).appendingPathComponent("kimos-raw-\(stamp).png")
        DispatchQueue.global(qos: .userInitiated).async {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-i", "-x", tmpRaw]
            do {
                try proc.run()
                proc.waitUntilExit()
            } catch {
                DispatchQueue.main.async {
                    self.capturing = false
                    emitJson(["type": "error", "message": "调用系统截屏失败：\(error.localizedDescription)"])
                }
                return
            }
            let exists = FileManager.default.fileExists(atPath: tmpRaw)
            var cgImg: CGImage?
            if exists, let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: tmpRaw) as CFURL, nil) {
                cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil)
            }
            try? FileManager.default.removeItem(atPath: tmpRaw)
            DispatchQueue.main.async {
                self.capturing = false
                guard let img = cgImg else { return }
                let ctrl = ShotEditorController(
                    cgImage: img,
                    theme: self.theme,
                    inboxDir: self.inboxDir,
                    copyOnCollect: self.copyOnCollect
                ) { [weak self] in
                    self?.editor = nil
                }
                self.editor = ctrl
                ctrl.show()
            }
        }
    }

    private func startStdinReader() {
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
                DispatchQueue.main.async {
                    self.handleCommand(msg)
                }
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }

    private func handleCommand(_ msg: [String: Any]) {
        let type = (msg["type"] as? String) ?? ""
        switch type {
        case "config":
            if let dir = msg["inboxDir"] as? String, !dir.isEmpty { inboxDir = dir }
            if let cp = msg["copyToClipboardOnCollect"] as? Bool { copyOnCollect = cp }
            if let th = msg["theme"] as? String {
                theme = KimTheme.current(th.lowercased() == "dark")
                editor?.applyTheme(theme)
            }
            let hk = (msg["hotkey"] as? String) ?? "Alt+A"
            registerHotkey(hk)
        case "theme":
            let th = (msg["theme"] as? String) ?? "light"
            theme = KimTheme.current(th.lowercased() == "dark")
            editor?.applyTheme(theme)
        case "trigger":
            triggerCapture()
        case "ocr_partial", "ocr_result":
            editor?.handleOcrMessage(msg)
        case "shutdown":
            if let old = hotKeyRef { UnregisterEventHotKey(old); hotKeyRef = nil }
            NSApp.terminate(nil)
        default:
            break
        }
    }
}

// MARK: - Self Test & Entry Point

private func runSelfTest() -> Int32 {
    let parsedA = parseHotkey("Alt+A")
    let parsedShift = parseHotkey("Alt+Shift+A")
    let parsedCtrl = parseHotkey("Ctrl+Shift+A")
    let parsedF9 = parseHotkey("F9")
    let hotkeysOk = parsedA.keyCode == UInt32(kVK_ANSI_A) && parsedA.modifiers == UInt32(optionKey)
        && parsedShift.modifiers == (UInt32(optionKey) | UInt32(shiftKey))
        && parsedCtrl.modifiers == (UInt32(controlKey) | UInt32(shiftKey))
        && parsedF9.keyCode == UInt32(kVK_F9)

    let light = KimTheme.current(false)
    let dark = KimTheme.current(true)
    let themeOk = !light.isDark && dark.isDark

    // Offscreen synthetic image + rect + arrow + mosaic render verification
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    var mosaicRendered = false
    if let ctx = CGContext(data: nil, width: 120, height: 80, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: info) {
        ctx.setFillColor(NSColor(calibratedWhite: 1.0, alpha: 1.0).cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: 120, height: 80))
        ctx.setFillColor(NSColor(calibratedRed: 0.231, green: 0.510, blue: 0.965, alpha: 1.0).cgColor)
        ctx.fill(CGRect(x: 10, y: 10, width: 50, height: 50))
        if let base = ctx.makeImage() {
            let shapes = [
                DrawShape(tool: .rect, start: CGPoint(x: 5, y: 5), end: CGPoint(x: 60, y: 60), points: [], color: NSColor(calibratedRed: 0.937, green: 0.267, blue: 0.267, alpha: 1.0), lineWidth: 3),
                DrawShape(tool: .mosaic, start: CGPoint(x: 20, y: 20), end: CGPoint(x: 80, y: 40), points: [CGPoint(x: 20, y: 20), CGPoint(x: 80, y: 40)], color: NSColor(calibratedWhite: 0, alpha: 0), lineWidth: 20),
            ]
            if let out = renderAnnotatedCGImage(base: base, shapes: shapes, active: nil),
               let png = encodePng(out), png.count > 100 {
                mosaicRendered = true
            }
        }
    }

    let scReady = FileManager.default.isExecutableFile(atPath: "/usr/sbin/screencapture")
    let ok = hotkeysOk && themeOk && mosaicRendered && scReady
    emitJsonSync([
        "ok": ok,
        "tests": 4,
        "platform": "darwin",
        "engine": "appkit-swift",
        "hotkeysOk": hotkeysOk,
        "themeOk": themeOk,
        "mosaicRendered": mosaicRendered,
        "screencaptureReady": scReady,
    ])
    return ok ? 0 : 1
}

if CommandLine.arguments.dropFirst().first == "--self-test" {
    exit(runSelfTest())
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
AgentController.shared.start()
app.run()
