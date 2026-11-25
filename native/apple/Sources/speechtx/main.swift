// 音声ファイルを SpeechAnalyzer / SpeechTranscriber で文字起こしし、区間ごとにJSONで出す
// 使い方: speechtx <audio> [--locale ja-JP] [--vocab 語1,語2,...]
// 出力(stdout): [{"from":ms,"to":ms,"text":"..."}]  処理時間などは stderr
import AVFoundation
import Foundation
import Speech

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

let args = CommandLine.arguments
guard args.count >= 2 else { log("usage: speechtx <audio> [--locale ja-JP] [--vocab a,b,c]"); exit(2) }
let url = URL(fileURLWithPath: args[1])
func opt(_ name: String) -> String? { args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
let localeId = opt("--locale") ?? "ja-JP"
// 固有名詞・専門用語のヒント（whisper の --prompt 相当）
let vocab = (opt("--vocab") ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }

struct Seg: Encodable { let from: Int; let to: Int; let text: String }

func run() async throws {
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: localeId)) else {
        throw NSError(domain: "speechtx", code: 1, userInfo: [NSLocalizedDescriptionKey: "unsupported locale \(localeId)"])
    }
    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
    if let req = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await req.downloadAndInstall()
    }
    let file = try AVAudioFile(forReading: url)
    let durationSec = Double(file.length) / file.processingFormat.sampleRate
    let t0 = Date()
    let collector = Task { () -> [Seg] in
        var out: [Seg] = []
        for try await r in transcriber.results {
            let text = String(r.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            out.append(Seg(from: Int(r.range.start.seconds * 1000), to: Int(r.range.end.seconds * 1000), text: text))
        }
        return out
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    if !vocab.isEmpty {
        let context = AnalysisContext()
        context.contextualStrings[.general] = vocab
        try await analyzer.setContext(context)
    }
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    let segs = try await collector.value
    let elapsed = Date().timeIntervalSince(t0)
    log(String(format: "audio=%.1fs elapsed=%.1fs rtf=%.3f segments=%d", durationSec, elapsed, elapsed / durationSec, segs.count))
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    FileHandle.standardOutput.write(try enc.encode(segs))
}

let sem = DispatchSemaphore(value: 0)
Task {
    do { try await run() } catch { log("error: \(error)"); exit(1) }
    sem.signal()
}
sem.wait()
