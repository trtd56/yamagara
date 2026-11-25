// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "diarize",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", from: "0.12.4")
    ],
    targets: [
        .executableTarget(
            name: "diarize",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")]
        )
    ]
)
