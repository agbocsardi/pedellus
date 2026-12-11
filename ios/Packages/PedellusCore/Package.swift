// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "PedellusCore",
    platforms: [.iOS("26.0"), .macOS("15.0")],
    products: [.library(name: "PedellusCore", targets: ["PedellusCore"])],
    targets: [
        .target(name: "PedellusCore", swiftSettings: [.swiftLanguageMode(.v6)]),
        .testTarget(name: "PedellusCoreTests", dependencies: ["PedellusCore"], swiftSettings: [.swiftLanguageMode(.v6)]),
    ]
)
