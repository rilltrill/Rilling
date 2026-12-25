import Capacitor
import CoreLocation
import Foundation
import HealthKit
import UIKit

/// Reads workouts and their GPS routes from Apple Health and hands them to the web app, which
/// finds the loops. Reading only: this plugin never writes to Health, and nothing it reads leaves
/// the phone.
///
/// The web side is src/sources/health/ (its `HealthPlugin` interface lists these methods).
@objc(RillingHealthPlugin)
public class RillingHealthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RillingHealthPlugin"
    public let jsName = "RillingHealth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "changes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "route", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAwake", returnType: CAPPluginReturnPromise)
    ]

    /// Only used after `HKHealthStore.isHealthDataAvailable()` said yes.
    private let store = HKHealthStore()

    /// Workouts, and the routes recorded with them. Both are needed to read a route.
    private var readTypes: Set<HKObjectType> {
        [HKObjectType.workoutType(), HKSeriesType.workoutRoute()]
    }

    // MARK: - Methods called from the web app

    /// Whether this device has Apple Health at all (iPhones do; older iPads do not).
    @objc func available(_ call: CAPPluginCall) {
        call.resolve(["available": HKHealthStore.isHealthDataAvailable()])
    }

    /// Shows Apple's permission sheet the first time; later calls return at once.
    ///
    /// iOS deliberately never tells an app whether reading was allowed: a refusal looks exactly
    /// like a Health app with no workouts in it. So this resolves either way, and only rejects
    /// when the request itself could not be made.
    @objc func requestAccess(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.reject("Apple Health is not available on this device.", "unavailable")
            return
        }
        let store = self.store
        store.requestAuthorization(toShare: Self.writeTypes, read: readTypes) { _, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
                return
            }
            #if DEBUG && targetEnvironment(simulator)
            if SampleWorkouts.wanted {
                SampleWorkouts.saveOnce(to: store) { error in
                    if let error {
                        call.reject("The sample workouts could not be saved: \(error.localizedDescription)", "failed", error)
                    } else {
                        call.resolve()
                    }
                }
                return
            }
            #endif
            call.resolve()
        }
    }

    /// Nothing (nil): Rilling never writes to Health. The one exception is the build check in
    /// the Simulator (see `SampleWorkouts`), which is not compiled into a build for a real iPhone.
    private static var writeTypes: Set<HKSampleType>? {
        #if DEBUG && targetEnvironment(simulator)
        if SampleWorkouts.wanted { return SampleWorkouts.types }
        #endif
        return nil
    }

    /// Keeps the screen from locking (`on`: true) while a long first read is under way: Health
    /// cannot be read on a locked iPhone, and Auto-Lock would cut a read of some minutes short.
    @objc func keepAwake(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = on
            call.resolve()
        }
    }

    /// The workouts saved to Health since `anchor` (a bookmark from an earlier call; none for
    /// "from the beginning"), at most `limit` of them, in the order Health stored them.
    ///
    /// Resolves with `workouts`, the `anchor` to pass next time, `deleted` (ids of workouts
    /// removed from Health since) and `more` (true when the limit cut the list short).
    @objc func changes(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.reject("Apple Health is not available on this device.", "unavailable")
            return
        }
        let limit = max(1, min(call.getInt("limit") ?? 100, 1000))
        var anchor: HKQueryAnchor?
        if let encoded = call.getString("anchor"), !encoded.isEmpty {
            guard let data = Data(base64Encoded: encoded),
                  let decoded = try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data)
            else {
                call.reject("The bookmark for Apple Health cannot be read.", "bad-anchor")
                return
            }
            anchor = decoded
        }

        let query = HKAnchoredObjectQuery(
            type: HKObjectType.workoutType(),
            predicate: nil,
            anchor: anchor,
            limit: limit
        ) { _, samples, deleted, newAnchor, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
                return
            }
            let workouts = (samples ?? []).compactMap { $0 as? HKWorkout }
            let gone = (deleted ?? []).map { $0.uuid.uuidString }
            var result: [String: Any] = [
                "workouts": workouts.map { Self.describe($0) },
                "deleted": gone,
                "more": (samples?.count ?? 0) + gone.count >= limit
            ]
            if let newAnchor,
               let data = try? NSKeyedArchiver.archivedData(withRootObject: newAnchor, requiringSecureCoding: true) {
                result["anchor"] = data.base64EncodedString()
            }
            call.resolve(result)
        }
        store.execute(query)
    }

    /// The GPS route of one workout: `segments`, one per stretch Health stored, each with
    /// parallel lists `lat` and `lng` (degrees times ten million, whole numbers) and `time`
    /// (milliseconds since 1970). A workout without a route gives no segments; `missing` is set
    /// when the workout itself is no longer in Health.
    @objc func route(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.reject("Apple Health is not available on this device.", "unavailable")
            return
        }
        guard let id = call.getString("id"), let uuid = UUID(uuidString: id) else {
            call.reject("That is not the id of a workout.", "bad-id")
            return
        }
        let find = HKSampleQuery(
            sampleType: HKObjectType.workoutType(),
            predicate: HKQuery.predicateForObject(with: uuid),
            limit: 1,
            sortDescriptors: nil
        ) { [weak self] _, samples, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
                return
            }
            guard let self, let workout = samples?.first as? HKWorkout else {
                call.resolve(["segments": [[String: Any]](), "missing": true])
                return
            }
            self.routes(of: workout, call: call)
        }
        store.execute(find)
    }

    // MARK: - Reading a route

    /// A workout can hold several routes (one per stretch between pauses, on some watches).
    private func routes(of workout: HKWorkout, call: CAPPluginCall) {
        let oldestFirst = NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)
        let query = HKSampleQuery(
            sampleType: HKSeriesType.workoutRoute(),
            predicate: HKQuery.predicateForObjects(from: workout),
            limit: HKObjectQueryNoLimit,
            sortDescriptors: [oldestFirst]
        ) { [weak self] _, samples, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
                return
            }
            guard let self else {
                call.reject("Rilling was closed while reading.", "failed")
                return
            }
            let routes = (samples ?? []).compactMap { $0 as? HKWorkoutRoute }
            self.read(routes, from: 0, collected: [], call: call)
        }
        store.execute(query)
    }

    /// Reads the routes one after the other; Health delivers each in several batches.
    private func read(_ routes: [HKWorkoutRoute], from index: Int, collected: [[String: Any]], call: CAPPluginCall) {
        guard index < routes.count else {
            call.resolve(["segments": collected])
            return
        }
        let points = RoutePoints()
        let query = HKWorkoutRouteQuery(route: routes[index]) { [weak self] _, locations, done, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
                return
            }
            points.add(locations ?? [])
            guard done else { return }
            guard let self else {
                call.reject("Rilling was closed while reading.", "failed")
                return
            }
            var next = collected
            if !points.isEmpty { next.append(points.asSegment()) }
            self.read(routes, from: index + 1, collected: next, call: call)
        }
        store.execute(query)
    }

    // MARK: - Describing a workout

    private static func describe(_ workout: HKWorkout) -> [String: Any] {
        var item: [String: Any] = [
            "id": workout.uuid.uuidString,
            "type": typeName(workout.workoutActivityType),
            "start": milliseconds(workout.startDate),
            "end": milliseconds(workout.endDate),
            "source": workout.sourceRevision.source.name
        ]
        if workout.duration.isFinite, workout.duration >= 0 {
            item["durationS"] = workout.duration
        }
        if let metres = workout.totalDistance?.doubleValue(for: .meter()), metres.isFinite, metres >= 0 {
            item["distanceM"] = metres
        }
        if let indoor = workout.metadata?[HKMetadataKeyIndoorWorkout] as? Bool, indoor {
            item["indoor"] = true
        }
        return item
    }

    private static func milliseconds(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    /// The names Apple's own "Export All Health Data" writes, so that the web app reads a workout
    /// the same way whichever road it came in by. Only the kinds that matter to a territory map
    /// are spelled out; every other kind is "Other" with its number.
    private static func typeName(_ type: HKWorkoutActivityType) -> String {
        switch type {
        case .running: return "HKWorkoutActivityTypeRunning"
        case .walking: return "HKWorkoutActivityTypeWalking"
        case .hiking: return "HKWorkoutActivityTypeHiking"
        case .cycling: return "HKWorkoutActivityTypeCycling"
        case .wheelchairRunPace: return "HKWorkoutActivityTypeWheelchairRunPace"
        case .wheelchairWalkPace: return "HKWorkoutActivityTypeWheelchairWalkPace"
        case .swimming: return "HKWorkoutActivityTypeSwimming"
        case .rowing: return "HKWorkoutActivityTypeRowing"
        case .paddleSports: return "HKWorkoutActivityTypePaddleSports"
        case .crossCountrySkiing: return "HKWorkoutActivityTypeCrossCountrySkiing"
        case .downhillSkiing: return "HKWorkoutActivityTypeDownhillSkiing"
        case .snowboarding: return "HKWorkoutActivityTypeSnowboarding"
        case .skatingSports: return "HKWorkoutActivityTypeSkatingSports"
        default: return "HKWorkoutActivityTypeOther\(type.rawValue)"
        }
    }

    /// A short word the web app can act on; the message itself is Apple's own.
    private static func code(for error: Error) -> String {
        guard let healthError = error as? HKError else { return "failed" }
        switch healthError.code {
        case .errorAuthorizationDenied, .errorAuthorizationNotDetermined:
            return "not-allowed"
        case .errorDatabaseInaccessible:
            // Health is locked away while the phone is locked.
            return "locked"
        case .errorHealthDataUnavailable, .errorHealthDataRestricted:
            return "unavailable"
        default:
            return "failed"
        }
    }
}

/// The points of one route while Health is still delivering them. Whole numbers cross to the web
/// app exactly and take a third of the room that long decimals would.
private final class RoutePoints {
    private var lat: [Int] = []
    private var lng: [Int] = []
    private var time: [Int64] = []

    var isEmpty: Bool { lat.isEmpty }

    func add(_ locations: [CLLocation]) {
        lat.reserveCapacity(lat.count + locations.count)
        lng.reserveCapacity(lng.count + locations.count)
        time.reserveCapacity(time.count + locations.count)
        for location in locations {
            let coordinate = location.coordinate
            // A negative accuracy is how Core Location marks a position as not valid.
            guard CLLocationCoordinate2DIsValid(coordinate), location.horizontalAccuracy >= 0 else { continue }
            lat.append(Int((coordinate.latitude * 1e7).rounded()))
            lng.append(Int((coordinate.longitude * 1e7).rounded()))
            time.append(Int64((location.timestamp.timeIntervalSince1970 * 1000).rounded()))
        }
    }

    func asSegment() -> [String: Any] {
        ["lat": lat, "lng": lng, "time": time]
    }
}

#if DEBUG && targetEnvironment(simulator)
/// Sample workouts for the build check (.github/workflows/iphone.yml).
///
/// The Simulator's Health app is empty and nothing can put a recorded run into it from outside.
/// So when the app is started there with RILLING_SAMPLE_WORKOUTS=1, the permission sheet also
/// asks to write, and three small workouts are saved before the first read: two outdoor runs
/// round a block each, and a treadmill run. The check then reads them back through the same
/// code a real iPhone uses. (Asking to write needs NSHealthUpdateUsageDescription in Info.plist.
/// It is there in every build, worded for the app as it ships, which never asks to write; so in
/// this check, and only there, the sheet shows "does not save anything" beside a request to save.)
enum SampleWorkouts {
    static var wanted: Bool {
        ProcessInfo.processInfo.environment["RILLING_SAMPLE_WORKOUTS"] == "1"
    }

    static let types: Set<HKSampleType> = [HKObjectType.workoutType(), HKSeriesType.workoutRoute()]

    private static let savedKey = "rilling.sampleWorkoutsSaved"

    static func saveOnce(to store: HKHealthStore, completion: @escaping (Error?) -> Void) {
        if UserDefaults.standard.bool(forKey: savedKey) {
            completion(nil)
            return
        }
        let day: TimeInterval = 86_400
        let now = Date()
        let first = block(latitude: 51.5, longitude: -0.12, start: now.addingTimeInterval(-3 * day))
        let second = block(latitude: 51.5, longitude: -0.09, start: now.addingTimeInterval(-2 * day))
        save(route: first, start: first[0].timestamp, to: store) { error in
            if let error {
                completion(error)
                return
            }
            save(route: second, start: second[0].timestamp, to: store) { error in
                if let error {
                    completion(error)
                    return
                }
                save(route: [], start: now.addingTimeInterval(-day), to: store) { error in
                    if error == nil {
                        UserDefaults.standard.set(true, forKey: savedKey)
                    }
                    completion(error)
                }
            }
        }
    }

    /// A lap round a square of 500 metres a side, a point every ten metres at five minutes a
    /// kilometre.
    private static func block(latitude: Double, longitude: Double, start: Date) -> [CLLocation] {
        let side = 500.0
        let perSide = 50
        let dLat = side / 111_320
        let dLng = side / (111_320 * cos(latitude * .pi / 180))
        let corners: [(Double, Double)] = [
            (latitude, longitude),
            (latitude + dLat, longitude),
            (latitude + dLat, longitude + dLng),
            (latitude, longitude + dLng),
            (latitude, longitude)
        ]
        var points: [CLLocation] = []
        for leg in 0..<4 {
            let (fromLat, fromLng) = corners[leg]
            let (toLat, toLng) = corners[leg + 1]
            for step in 0..<perSide {
                let part = Double(step) / Double(perSide)
                points.append(location(
                    latitude: fromLat + (toLat - fromLat) * part,
                    longitude: fromLng + (toLng - fromLng) * part,
                    at: start.addingTimeInterval(Double(points.count) * 3)
                ))
            }
        }
        points.append(location(latitude: latitude, longitude: longitude, at: start.addingTimeInterval(Double(points.count) * 3)))
        return points
    }

    private static func location(latitude: Double, longitude: Double, at time: Date) -> CLLocation {
        CLLocation(
            coordinate: CLLocationCoordinate2D(latitude: latitude, longitude: longitude),
            altitude: 20,
            horizontalAccuracy: 5,
            verticalAccuracy: 5,
            course: -1,
            speed: 3.3,
            timestamp: time
        )
    }

    /// Saves a running workout: outdoors with `route`, or on a treadmill when the route is empty.
    private static func save(
        route: [CLLocation],
        start: Date,
        to store: HKHealthStore,
        completion: @escaping (Error?) -> Void
    ) {
        let indoor = route.isEmpty
        let end = route.last?.timestamp ?? start.addingTimeInterval(1800)
        let configuration = HKWorkoutConfiguration()
        configuration.activityType = .running
        configuration.locationType = indoor ? .indoor : .outdoor
        let builder = HKWorkoutBuilder(healthStore: store, configuration: configuration, device: nil)
        builder.beginCollection(withStart: start) { began, error in
            guard began else {
                completion(error ?? failure("the workout could not be started"))
                return
            }
            builder.addMetadata([HKMetadataKeyIndoorWorkout: indoor]) { added, error in
                guard added else {
                    completion(error ?? failure("the workout could not be described"))
                    return
                }
                builder.endCollection(withEnd: end) { ended, error in
                    guard ended else {
                        completion(error ?? failure("the workout could not be ended"))
                        return
                    }
                    builder.finishWorkout { workout, error in
                        guard let workout else {
                            completion(error ?? failure("the workout could not be saved"))
                            return
                        }
                        if indoor {
                            completion(nil)
                            return
                        }
                        let routeBuilder = HKWorkoutRouteBuilder(healthStore: store, device: nil)
                        routeBuilder.insertRouteData(route) { inserted, error in
                            guard inserted else {
                                completion(error ?? failure("the route could not be added"))
                                return
                            }
                            routeBuilder.finishRoute(with: workout, metadata: nil) { saved, error in
                                completion(saved == nil ? (error ?? failure("the route could not be saved")) : nil)
                            }
                        }
                    }
                }
            }
        }
    }

    private static func failure(_ what: String) -> Error {
        NSError(domain: "RillingSampleWorkouts", code: 1, userInfo: [NSLocalizedDescriptionKey: what])
    }
}
#endif
