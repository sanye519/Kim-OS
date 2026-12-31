// Kim OS macOS Native Offline OCR Engine (Apple Vision Framework)
// Compiled on demand via built-in swiftc (zero third-party dependencies).
// CLI contract matches tools/screenshot-ocr.cs:
//   screenshot-ocr --self-test
//   screenshot-ocr --daemon   (NDJSON stdin/stdout)
//   screenshot-ocr <imagePath> [preferLang]

import Foundation
import CoreGraphics
import ImageIO
import Vision

func jsonString(_ dict: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let str = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"error\":\"json encode failed\"}"
    }
    return str
}

func emitLine(_ dict: [String: Any]) {
    let line = jsonString(dict) + "\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
    fflush(stdout)
}

func resolveLanguages(preferLang: String, supported: [String]) -> [String] {
    let low = preferLang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let desired: [String]
    if low.hasPrefix("zh") {
        desired = ["zh-Hans", "zh-Hant", "en-US"]
    } else if low.hasPrefix("en") {
        desired = ["en-US", "zh-Hans"]
    } else if low.hasPrefix("ja") {
        desired = ["ja-JP", "en-US", "zh-Hans"]
    } else if low.hasPrefix("ko") {
        desired = ["ko-KR", "en-US"]
    } else {
        desired = ["zh-Hans", "en-US", "zh-Hant", "ja-JP", "ko-KR"]
    }
    let supSet = Set(supported)
    let matched = desired.filter { supSet.contains($0) }
    return matched.isEmpty ? (supported.isEmpty ? ["en-US"] : Array(supported.prefix(3))) : matched
}

func recognizeText(filePath: String, preferLang: String) throws -> String {
    let url = URL(fileURLWithPath: filePath)
    guard FileManager.default.fileExists(atPath: url.path) else {
        throw NSError(domain: "KimOsOcr", code: 2, userInfo: [NSLocalizedDescriptionKey: "图片文件不存在"])
    }
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "KimOsOcr", code: 3, userInfo: [NSLocalizedDescriptionKey: "无法解码图片文件"])
    }
    // Apple Vision VNRecognizeTextRequest rejects images with any dimension <= 2px.
    if cgImage.width <= 2 || cgImage.height <= 2 {
        return ""
    }

    var recognizedLines: [(y: CGFloat, x: CGFloat, text: String)] = []
    var reqError: Error?

    let request = VNRecognizeTextRequest { req, err in
        if let err = err {
            reqError = err
            return
        }
        guard let results = req.results as? [VNRecognizedTextObservation] else { return }
        for obs in results {
            guard let top = obs.topCandidates(1).first else { continue }
            let trimmed = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            // Vision boundingBox origin is bottom-left; higher midY means higher on screen.
            recognizedLines.append((y: obs.boundingBox.midY, x: obs.boundingBox.minX, text: trimmed))
        }
    }
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if #available(macOS 13.0, *) {
        if let supported = try? request.supportedRecognitionLanguages() {
            request.recognitionLanguages = resolveLanguages(preferLang: preferLang, supported: supported)
        }
    } else {
        if let supported = try? VNRecognizeTextRequest.supportedRecognitionLanguages(for: .accurate, revision: VNRecognizeTextRequestRevision2) {
            request.recognitionLanguages = resolveLanguages(preferLang: preferLang, supported: supported)
        }
    }

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])
    if let err = reqError {
        throw err
    }

    // Sort top-to-bottom; cluster items on roughly the same horizontal band left-to-right.
    recognizedLines.sort { a, b in
        if abs(a.y - b.y) > 0.015 {
            return a.y > b.y
        }
        return a.x < b.x
    }
    return recognizedLines.map { $0.text }.joined(separator: "\n")
}

func runSelfTest() -> Int32 {
    var langCount = 0
    if #available(macOS 13.0, *) {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        langCount = (try? req.supportedRecognitionLanguages().count) ?? 0
    } else {
        langCount = (try? VNRecognizeTextRequest.supportedRecognitionLanguages(for: .accurate, revision: VNRecognizeTextRequestRevision2).count) ?? 0
    }
    emitLine([
        "ok": true,
        "platform": "darwin",
        "engine": "apple-vision",
        "languages": langCount,
    ])
    return 0
}

func runDaemon() -> Int32 {
    emitLine(["type": "ready"])
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            continue
        }
        let type = (msg["type"] as? String) ?? "ocr"
        if type == "shutdown" {
            break
        }
        let reqId = (msg["reqId"] as? String) ?? ""
        let rawFile = (msg["file"] as? String) ?? ""
        let lang = ((msg["lang"] as? String) ?? "").isEmpty ? "auto" : ((msg["lang"] as? String) ?? "auto")
        autoreleasepool {
            do {
                let text = try recognizeText(filePath: rawFile, preferLang: lang)
                emitLine([
                    "reqId": reqId,
                    "ok": true,
                    "text": text,
                    "error": "",
                ])
            } catch {
                emitLine([
                    "reqId": reqId,
                    "ok": false,
                    "text": "",
                    "error": error.localizedDescription,
                ])
            }
        }
    }
    return 0
}

let args = Array(CommandLine.arguments.dropFirst())
if args.first == "--self-test" {
    exit(runSelfTest())
}
if args.first == "--daemon" {
    exit(runDaemon())
}
guard let filePath = args.first, !filePath.isEmpty else {
    FileHandle.standardError.write("缺少待识别图片路径".data(using: .utf8)!)
    exit(2)
}
let preferLang = args.count > 1 ? args[1] : "auto"
do {
    let text = try recognizeText(filePath: filePath, preferLang: preferLang)
    if let data = text.data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
    fflush(stdout)
    exit(0)
} catch {
    let msg = error.localizedDescription
    if let data = msg.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
    exit(1)
}
