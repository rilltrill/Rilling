import Capacitor
import CoreLocation
import Foundation
import HealthKit

/// Reads workouts and their GPS routes from Apple Health and hands them to the web app, which
/// finds the loops. Reading only: this plugin never writes to Health, and nothing it reads leaves
/// the phone.
///
/// The web side is src/sources/health/ (its `HealthPlugin` interface lists these four methods).
@objc(RillingHealthPlugin)
public class RillingHealthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RillingHealthPlugin"
    public let jsName = "RillingHealth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "changes", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "route", returnType: CAPPluginReturnPromise)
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
        store.requestAuthorization(toShare: [], read: readTypes) { _, error in
            if let error {
                call.reject(error.localizedDescription, Self.code(for: error), error)
            } else {
                call.resolve()
            }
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
