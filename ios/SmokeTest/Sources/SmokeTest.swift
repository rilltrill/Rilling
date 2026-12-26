import XCTest

/// The build check, end to end, in the iOS Simulator, in two parts.
///
/// 1. The app as it ships: Connect Apple Health, Apple's own permission sheet (reading only),
///    and the app's answer to a Health app that holds no workouts.
/// 2. The same app started with RILLING_SAMPLE_WORKOUTS=1, which lets a Simulator build save
///    three sample workouts to Health first (see SampleWorkouts in native/health): two runs
///    round a block each, and a treadmill run. The test then waits for territory drawn from
///    workouts that the native plugin read back out of Health.
final class SmokeTest: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "io.github.rilltrill.rilling")

    override func setUp() {
        // The second part runs even when the first found something wrong: one run of this
        // check on a cloud Mac should tell as much as it can.
        continueAfterFailure = true
    }

    func testReadsWorkoutsFromAppleHealth() {
        readOnlyRequest()
        app.terminate()
        sampleWorkouts()
    }

    /// Part 1: what a real iPhone does. Nothing is written, so only reading is asked for.
    private func readOnlyRequest() {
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

        // On a slow cloud Mac the first press can go unanswered: the page is up, the tap is made,
        // and half a minute later nothing has come of it. A person would press again; so does the
        // test, once, and says so (the build check turns that line into a warning, and prints
        // what the app asked of Health, so that the cause can be told).
        if find(Self.sheet, within: 30) == nil, connect.exists {
            print("SMOKE: (the first press of Connect Apple Health brought no sheet; pressing once more)")
            picture("2-no-sheet-after-first-press")
            press(connect)
        }
        guard allowEverything(picture: "2-permission-read-only") else { return }
        print("SMOKE: reading allowed (read-only request)")

        // The Simulator's Health app is empty: the app says so instead of showing nothing.
        let nothing = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@", "showed Rilling no workouts"))
            .firstMatch
        if nothing.waitForExistence(timeout: 120) {
            print("SMOKE: the app read an empty Health and said so")
        } else {
            XCTFail("After allowing, the app did not report on the (empty) Health.\n\(app.debugDescription)")
        }
        picture("3-empty-health")
    }

    /// Part 2: sample workouts in Health, read through the plugin, become territory.
    private func sampleWorkouts() {
        app.launchEnvironment["RILLING_SAMPLE_WORKOUTS"] = "1"
        app.launch()

        // Connected in part 1, the app reads Health by itself when it starts; saving the samples
        // needs a second permission, so Apple's sheet comes up again. If part 1 never connected,
        // the button is still there to press.
        let connect = app.buttons["Connect Apple Health"]
        let deadline = Date().addingTimeInterval(240)
        var sheetUp = false
        var pressed = false
        while Date() < deadline {
            if find(Self.sheet, within: 2) != nil {
                sheetUp = true
                break
            }
            if !pressed, connect.exists {
                press(connect)
                pressed = true
            }
        }
        guard sheetUp, allowEverything(picture: "4-permission-samples") else {
            if !sheetUp {
                picture("4-no-permission-sheet")
                XCTFail("Apple's permission sheet did not come up for the sample workouts.\n\(everywhere())")
            }
            return
        }
        print("SMOKE: reading and saving samples allowed")

        // Two outdoor runs make two loops; the treadmill run claims nothing.
        let territory = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@", "2 loops from 2 runs"))
            .firstMatch
        guard territory.waitForExistence(timeout: 240) else {
            picture("5-no-territory")
            XCTFail("No territory from the workouts in Health.\n\(app.debugDescription)")
            return
        }
        print("SMOKE: territory drawn from workouts read out of Apple Health")
        // Let the page settle on the new ground before the picture.
        Thread.sleep(forTimeInterval: 8)
        picture("5-territory")

        // The Apple Health card under Add runs says what Health has shown.
        // (A button that can be "pressed in" is not listed among the plain buttons.)
        let add = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", "Add runs"))
            .firstMatch
        if !add.waitForExistence(timeout: 10) {
            print("SMOKE: (no Add runs button found)")
        } else {
            press(add)
            let shown = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@", "Health has shown 3 workouts so far, 2 with a route"))
                .firstMatch
            if shown.waitForExistence(timeout: 20) {
                print("SMOKE: the card counts 3 workouts, 2 with a route")
            } else {
                print("SMOKE: (the Apple Health card did not show its count)")
            }
            // The panel is known to the test a moment before it has finished sliding in.
            Thread.sleep(forTimeInterval: 2)
            picture("6-add-runs")
        }
    }

    /// What Apple's permission sheet calls its switch for everything, in the iOS versions seen.
    private static let sheet = ["Turn On All", "Turn All On", "Turn All Categories On"]

    /// Apple's permission sheet: switch everything on, then Allow. False when it did not work.
    private func allowEverything(picture name: String) -> Bool {
        guard let everything = find(Self.sheet, within: 90) else {
            picture("\(name)-missing")
            XCTFail("Apple's permission sheet did not come up.\n\(everywhere())")
            return false
        }
        print("SMOKE: the permission sheet is up")
        everything.tap()
        picture(name)
        guard let allow = find(["Allow"], within: 20) else {
            XCTFail("No Allow button on the permission sheet.\n\(everywhere())")
            return false
        }
        allow.tap()
        return true
    }

    /// Taps the middle of something on the page. (For what a web view shows, XCUITest knows the
    /// frame but cannot work out a "hit point", so a plain tap() fails.)
    private func press(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    /// Asks the build machine for a picture of the screen: leaves a note in a folder both can
    /// see (programs in the Simulator see the Mac's own disk), and waits until the machine has
    /// taken the picture and removed the note. A picture that cannot be taken is not a fault of
    /// the app, so nothing here can fail the test. (XCTest's own screenshot can: it times out.)
    private func picture(_ name: String) {
        let folder = ProcessInfo.processInfo.environment["SMOKE_OUT"] ?? "/tmp/rilling-smoke"
        let files = FileManager.default
        try? files.createDirectory(atPath: folder, withIntermediateDirectories: true)
        let note = "\(folder)/want-\(name)"
        guard files.createFile(atPath: note, contents: nil) else {
            print("SMOKE: (could not ask for the picture \(name))")
            return
        }
        let deadline = Date().addingTimeInterval(20)
        while files.fileExists(atPath: note), Date() < deadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        if files.fileExists(atPath: note) {
            try? files.removeItem(atPath: note)
            print("SMOKE: (no picture \(name): nobody took it)")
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
