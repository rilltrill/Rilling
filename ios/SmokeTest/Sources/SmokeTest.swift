import XCTest

/// The build check, end to end, in the iOS Simulator: starts the app, connects Apple Health
/// through Apple's own permission sheet, and waits for territory drawn from workouts that were
/// read out of Health by the native plugin.
///
/// The workouts are samples the app saves itself when started with RILLING_SAMPLE_WORKOUTS=1
/// (see SampleWorkouts in native/health): two runs round a block each, and a treadmill run.
final class SmokeTest: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "io.github.rilltrill.rilling")

    override func setUp() {
        continueAfterFailure = false
    }

    func testReadsWorkoutsFromAppleHealth() {
        app.launchEnvironment["RILLING_SAMPLE_WORKOUTS"] = "1"
        app.launch()

        // The page inside the shell.
        let connect = app.buttons["Connect Apple Health"]
        guard connect.waitForExistence(timeout: 240) else {
            picture("1-no-welcome")
            XCTFail("The welcome screen never offered Apple Health.\n\(app.debugDescription)")
            return
        }
        print("SMOKE: the page is up and offers Apple Health")
        picture("1-welcome")
        press(connect)

        // Apple's permission sheet.
        guard let everything = find(["Turn On All", "Turn All On", "Turn All Categories On"], within: 90) else {
            picture("2-no-permission-sheet")
            XCTFail("Apple's permission sheet did not come up.\n\(everywhere())")
            return
        }
        print("SMOKE: the permission sheet is up")
        everything.tap()
        picture("2-permission")
        guard let allow = find(["Allow"], within: 20) else {
            XCTFail("No Allow button on the permission sheet.\n\(everywhere())")
            return
        }
        allow.tap()
        print("SMOKE: reading allowed")

        // Two outdoor runs make two loops; the treadmill run claims nothing.
        let territory = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@", "2 loops from 2 runs"))
            .firstMatch
        guard territory.waitForExistence(timeout: 240) else {
            picture("3-no-territory")
            XCTFail("No territory from the workouts in Health.\n\(app.debugDescription)")
            return
        }
        print("SMOKE: territory drawn from workouts read out of Apple Health")
        // Let the map settle on the new ground before the picture.
        Thread.sleep(forTimeInterval: 8)
        picture("3-territory")

        // The Apple Health card under Add runs says what Health has shown.
        let add = app.buttons["Add runs"]
        if add.waitForExistence(timeout: 10) {
            press(add)
            let shown = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@", "Health has shown 3 workouts so far, 2 with a route"))
                .firstMatch
            if shown.waitForExistence(timeout: 20) {
                print("SMOKE: the card counts 3 workouts, 2 with a route")
            } else {
                print("SMOKE: (the Apple Health card did not show its count)")
            }
            picture("4-add-runs")
        }
    }

    /// Taps the middle of something on the page. (For what a web view shows, XCUITest knows the
    /// frame but cannot work out a "hit point", so a plain tap() fails.)
    private func press(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    /// Saves a picture of the screen where the build machine can pick it up. (Programs in the
    /// Simulator see the Mac's own disk.)
    private func picture(_ name: String) {
        let folder = ProcessInfo.processInfo.environment["SMOKE_OUT"] ?? "/tmp/rilling-smoke"
        try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        let png = XCUIScreen.main.screenshot().pngRepresentation
        if !FileManager.default.createFile(atPath: "\(folder)/\(name).png", contents: png) {
            print("SMOKE: (could not save the picture \(name))")
        }
    }

    /// The first element with one of these labels, in the app or in what iOS shows over it.
    private func find(_ labels: [String], within seconds: TimeInterval) -> XCUIElement? {
        let places = [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")]
        let wanted = NSPredicate(format: "label IN %@", labels)
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            for place in places {
                let found = place.descendants(matching: .any).matching(wanted)
                // A switch or a cell and the text inside it share the label: any of them will do.
                for kind in [XCUIElement.ElementType.button, .switch, .cell, .staticText, .any] {
                    let element = found.matching(kind, identifier: nil).firstMatch
                    if element.exists { return element }
                }
            }
            Thread.sleep(forTimeInterval: 1)
        } while Date() < deadline
        return nil
    }

    /// What is on screen, for the log of a failed run.
    private func everywhere() -> String {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        return "APP:\n\(app.debugDescription)\nSPRINGBOARD:\n\(springboard.debugDescription)"
    }
}
