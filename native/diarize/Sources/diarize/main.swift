// diarize <audio.wav>
// 与えられたWAVファイル（16kHz mono推奨）をオフラインVBxパイプラインで話者分離し、
// [{"speaker": "S1", "start": 1.23, "end": 4.56, "embedding": [...]}, ...] をstdoutにJSONで出力する。
// embedding は区間の声の特徴（256次元）。自分の声の判別（#74）に使う
import FluidAudio
import Foundation

guard CommandLine.arguments.count > 1 else {
    FileHandle.standardError.write("usage: diarize <audio.wav>\n".data(using: .utf8)!)
    exit(1)
}
let path = CommandLine.arguments[1]

do {
    // 設定は eval/speakers.ts で保存済みの声の特徴から選んだ値。
    // 既定（threshold 0.6・1秒）だと相手側の話者が増えすぎる。上限（maxSpeakers）は大人数の会議で減らしすぎるので付けない
    var config = OfflineDiarizerConfig.default
    config.clustering.threshold = 0.85
    config.embedding.minSegmentDurationSeconds = 3.0
    let manager = OfflineDiarizerManager(config: config)
    try await manager.prepareModels()
    let result = try await manager.process(URL(fileURLWithPath: path))
    let segments: [[String: Any]] = result.segments.map {
        var o: [String: Any] = ["speaker": $0.speakerId, "start": $0.startTimeSeconds, "end": $0.endTimeSeconds]
        if !$0.embedding.isEmpty { o["embedding"] = $0.embedding.map { (Double($0) * 10000).rounded() / 10000 } }
        return o
    }
    let data = try JSONSerialization.data(withJSONObject: segments)
    FileHandle.standardOutput.write(data)
} catch {
    FileHandle.standardError.write("diarize failed: \(error)\n".data(using: .utf8)!)
    exit(1)
}
