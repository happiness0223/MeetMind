// swift-tools-version: 6.0
import PackageDescription

let infoPlistPath = "\(Context.packageDirectory)/Info.plist"

let package = Package(
    name: "MeetMindHelper",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "MeetMindHelper", targets: ["MeetMindHelper"])
    ],
    targets: [
        .executableTarget(
            name: "MeetMindHelper",
            path: "Sources/MeetMindHelper",
            linkerSettings: [
                .linkedFramework("Foundation"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("AppKit"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("VideoToolbox"),
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", infoPlistPath
                ])
            ]
        )
    ],
    swiftLanguageModes: [.v6]
)
