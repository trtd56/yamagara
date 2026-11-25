// swift-tools-version: 6.0
import PackageDescription

// Apple標準のオンデバイスAPI（SpeechAnalyzer / FoundationModels）を使うツール（speechtx: 本番用書き起こし、fmserver: 評価用）
let package = Package(
    name: "apple",
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(name: "speechtx", swiftSettings: [.swiftLanguageMode(.v5)]),
        .executableTarget(name: "fmserver", swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
