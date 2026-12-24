// swift-tools-version: 5.9
import PackageDescription

// The native half of Rilling's Apple Health reader. `npx cap sync ios` finds this package through
// package.json ("rilling-health") and adds it to ios/App/CapApp-SPM/Package.swift.
let package = Package(
    name: "RillingHealth",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "RillingHealth", targets: ["RillingHealthPlugin"])
    ],
    dependencies: [
        // The same copy of Capacitor the app itself uses (every plugin must point at this path).
        .package(name: "capacitor-ios", path: "../../ios/App/CapApp-SPM/symlinks/capacitor-ios")
    ],
    targets: [
        .target(
            name: "RillingHealthPlugin",
            dependencies: [.product(name: "Capacitor", package: "capacitor-ios")],
            path: "ios/Sources/RillingHealthPlugin")
    ]
)
