// HealthKitService.swift
import Combine
import CoreLocation
import Foundation
import HealthKit
import Supabase
import UIKit

/// The observer must exist at app launch, even for a background wake with no visible tab.
@MainActor
final class HealthKitService: ObservableObject {
    @Published private(set) var isSyncing = false
    @Published private(set) var hasWorkouts: Bool?
    @Published private(set) var errorMessage: String?
    let repository = ActivityRepository()
    weak var feedbackPlan: PlanService?
    private let store = HKHealthStore()
    private let defaults = UserDefaults.standard
    private let client = SupabaseClientProvider.client
    private var observer: HKObserverQuery?
    private var unlockObserver: AnyCancellable?
    private var waitingForUnlock = false
    private var syncing: Task<Void, Never>?
    private var retry = false
    private var owner: UUID?
    private let quantities: [HKQuantityTypeIdentifier] = [
        .heartRate, .activeEnergyBurned, .distanceWalkingRunning, .distanceCycling,
        .distanceSwimming, .runningPower, .cyclingPower, .cyclingCadence, .stepCount,
        .swimmingStrokeCount
    ]

    init() {
        if let id = client.auth.currentUser?.id, isConnected(id) { observe(userId: id) }
    }

    func isConnected(_ id: UUID) -> Bool {
        defaults.bool(forKey: "health.enabled.\(id)")
    }

    func requestAccess(userId: UUID) async -> Bool {
        guard HKHealthStore.isHealthDataAvailable() else {
            errorMessage = "Apple Health isn’t available on this device."
            return false
        }
        let types = quantities.map { HKQuantityType($0) as HKObjectType }
        var read = Set(types)
        read.insert(HKObjectType.workoutType())
        read.insert(HKSeriesType.workoutRoute())
        do {
            try await store.requestAuthorization(toShare: [], read: read)
            // HealthKit doesn't reveal which reads were authorized.
            defaults.set(true, forKey: "health.enabled.\(userId)")
            observe(userId: userId)
            return true
        } catch {
            errorMessage = "Health access could not be requested. You can try again in Profile."
            return false
        }
    }

    func stop() {
        if let observer { store.stop(observer) }
        observer = nil
        unlockObserver = nil
        waitingForUnlock = false
        owner = nil
        errorMessage = nil
        syncing?.cancel()
        hasWorkouts = nil
    }

    private func observe(userId: UUID) {
        guard owner != userId, HKHealthStore.isHealthDataAvailable() else { return }
        stop()
        owner = userId
        unlockObserver = NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)
            .sink { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.owner == userId, self.waitingForUnlock else { return }
                    await self.syncAndMatch(userId: userId)
                }
            }
        let query = HKObserverQuery(sampleType: .workoutType(), predicate: nil) { [weak self] _, done, error in
            Task { @MainActor in
                defer { done() }
                guard let self, self.owner == userId else { return }
                if let error {
                    if (error as? HKError)?.code == .errorDatabaseInaccessible { self.waitingForUnlock = true }
                    return
                }
                await self.syncAndMatch(userId: userId)
            }
        }
        observer = query
        store.execute(query)
        Task { try? await store.enableBackgroundDelivery(for: .workoutType(), frequency: .immediate) }
    }

    private func syncAndMatch(userId: UUID) async {
        await sync(userId: userId)
        guard owner == userId, !waitingForUnlock, hasWorkouts == true else { return }
        // A background wake can arrive before SwiftUI creates the main tabs.
        let plans = feedbackPlan ?? PlanService()
        if plans.trainingPlan == nil { await plans.refreshPlan(userId: userId) }
        await plans.generatePendingFeedback(repository: repository)
    }

    func sync(userId: UUID) async {
        guard isConnected(userId), client.auth.currentUser?.id == userId else { return }
        observe(userId: userId)
        if let syncing {
            retry = true
            await syncing.value
            return
        }
        await syncIfNeeded(userId: userId)
    }

    private func syncIfNeeded(userId: UUID) async {
        guard owner == userId, syncing == nil else { return }
        isSyncing = true
        defer { syncing = nil; isSyncing = false }
        let task = Task {
            repeat {
                retry = false
                do {
                    let checkpoint = HealthKitSyncCheckpoint(userId: userId, defaults: defaults)
                    hasWorkouts = try await checkpoint.run {
                        try await pullChanges(userId: userId, checkpoint: checkpoint)
                    }
                    guard owner == userId else { return }
                    waitingForUnlock = false
                    errorMessage = nil
                    repository.didSync()
                } catch {
                    guard owner == userId, !Task.isCancelled else { return }
                    waitingForUnlock = (error as? HKError)?.code == .errorDatabaseInaccessible
                    if !waitingForUnlock {
                        errorMessage = "Workouts will retry on the next sync."
                    }
                    return
                }
            } while retry && !Task.isCancelled
        }
        syncing = task
        await task.value
    }

    private func pullChanges(userId: UUID, checkpoint: HealthKitSyncCheckpoint) async throws -> Bool {
        let predicate = HKQuery.predicateForSamples(withStart: checkpoint.start, end: nil, options: .strictStartDate)
        var anchor = checkpoint.anchor.flatMap {
            try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: $0)
        }

        // Only checkpoint the anchor. HealthKit keeps the samples for retries.
        while true {
            try Task.checkCancellation()
            let descriptor = HKAnchoredObjectQueryDescriptor(
                predicates: [.workout(predicate)], anchor: anchor, limit: 20
            )
            let page = try await descriptor.result(for: store)
            for workout in page.addedSamples {
                try Task.checkCancellation()
                let upload = try await enrich(workout, userId: userId)
                try Task.checkCancellation()
                try await repository.upload(upload)
            }
            for deletion in page.deletedObjects {
                try Task.checkCancellation()
                try await repository.delete(userId: userId, externalId: deletion.uuid)
            }
            let data = try NSKeyedArchiver.archivedData(withRootObject: page.newAnchor, requiringSecureCoding: true)
            checkpoint.uploadedPage(anchor: data)
            anchor = page.newAnchor
            if page.addedSamples.count + page.deletedObjects.count < 20 { break }
        }
        let recent = HKSampleQueryDescriptor(predicates: [.workout(predicate)], sortDescriptors: [], limit: 1)
        let samples = try await recent.result(for: store)
        return !samples.isEmpty
    }

    private func enrich(_ workout: HKWorkout, userId: UUID) async throws -> HealthKitUpload {
        let revision = workout.sourceRevision
        let source = revision.source
        let zone = (workout.metadata?[HKMetadataKeyTimeZone] as? String).flatMap(TimeZone.init(identifier:)) ?? .current
        let local = ISO8601DateFormatter()
        local.timeZone = zone
        local.formatOptions = [.withFullDate, .withTime, .withDashSeparatorInDate, .withColonSeparatorInTime]
        let (type, sport) = Self.classify(workout.workoutActivityType)
        var activity = WorkoutActivity(
            id: workout.uuid, userId: userId, externalId: workout.uuid.uuidString, activityType: type,
            normalizedSport: sport, startDate: workout.startDate, endDate: workout.endDate,
            startDateLocal: local.string(from: workout.startDate), durationSeconds: Int(workout.duration.rounded()),
            elapsedSeconds: Int(workout.endDate.timeIntervalSince(workout.startDate).rounded())
        )
        activity.tzOffsetMinutes = zone.secondsFromGMT(for: workout.startDate) / 60
        activity.sourceName = source.name
        activity.sourceBundleId = source.bundleIdentifier
        activity.isAppleWatch = source.bundleIdentifier.hasPrefix("com.apple.") &&
            (revision.productType?.hasPrefix("Watch") == true || workout.device?.model == "Watch")
        activity.isIndoor = workout.metadata?[HKMetadataKeyIndoorWorkout] as? Bool
        activity.elevationGainMeters = (workout.metadata?[HKMetadataKeyElevationAscended] as? HKQuantity)?
            .doubleValue(for: .meter())
        let bpm = HKUnit.count().unitDivided(by: .minute())
        let hr = workout.statistics(for: HKQuantityType(.heartRate))
        activity.averageHeartrate = hr?.averageQuantity()?.doubleValue(for: bpm)
        activity.maxHeartrate = hr?.maximumQuantity()?.doubleValue(for: bpm)
        activity.activeEnergyKcal = workout.statistics(for: HKQuantityType(.activeEnergyBurned))?
            .sumQuantity()?.doubleValue(for: .kilocalorie())
        let power: HKQuantityTypeIdentifier = sport == "bike" ? .cyclingPower : .runningPower
        activity.averageWatts = workout.statistics(for: HKQuantityType(power))?.averageQuantity()?.doubleValue(for: .watt())
        if let strokes = workout.statistics(for: HKQuantityType(.swimmingStrokeCount))?.sumQuantity() {
            activity.swimmingStrokes = Int(strokes.doubleValue(for: .count()))
        }
        let distance: HKQuantityTypeIdentifier = sport == "bike" ? .distanceCycling :
            (sport == "swim" ? .distanceSwimming : .distanceWalkingRunning)
        activity.distanceMeters = workout.statistics(for: HKQuantityType(distance))?
            .sumQuantity()?.doubleValue(for: .meter()) ?? workout.totalDistance?.doubleValue(for: .meter())
        if let meters = activity.distanceMeters, workout.duration > 0 { activity.averageSpeed = meters / workout.duration }
        if sport == "bike" {
            activity.averageCadence = workout.statistics(for: HKQuantityType(.cyclingCadence))?
                .averageQuantity()?.doubleValue(for: bpm)
        } else if sport == "run", workout.duration > 0,
                  let steps = workout.statistics(for: HKQuantityType(.stepCount))?.sumQuantity() {
            activity.averageCadence = steps.doubleValue(for: .count()) * 60 / workout.duration
        }
        let associated = HKQuery.predicateForObjects(from: workout)
        activity.routePolyline = try await route(predicate: associated)
        let events = workout.workoutEvents ?? []
        let laps = events.filter { $0.type == .lap }
        let segmentEvents = events.filter { $0.type == .segment }
        let markerEvents = events.filter { $0.type == .marker }
        let markers = laps.isEmpty ? segmentEvents : laps
        let workoutInterval = DateInterval(start: workout.startDate, end: workout.endDate)
        let activities = workout.workoutActivities
        let activityIntervals = SegmentSelection.activityIntervals(
            activities.map { ($0.startDate, $0.endDate) }, workoutEnd: workout.endDate
        )

        var samples: [HKQuantityTypeIdentifier: [HKQuantitySample]] = [:]
        if !markers.isEmpty || !markerEvents.isEmpty || activityIntervals.count >= 2 {
            var metrics: Set<HKQuantityTypeIdentifier> = [distance, power, .heartRate, .cyclingCadence, .stepCount]
            if workout.workoutActivityType == .swimBikeRun {
                metrics.formUnion([.distanceSwimming, .distanceCycling, .cyclingPower])
            }
            for metric in metrics {
                let query = HKSampleQueryDescriptor(
                    predicates: [.quantitySample(type: HKQuantityType(metric), predicate: associated)], sortDescriptors: []
                )
                samples[metric] = try await query.result(for: store)
            }
        }

        func metrics(for interval: DateInterval, index: Int, sport: String) -> WorkoutLap {
            let distance: HKQuantityTypeIdentifier = sport == "bike" ? .distanceCycling :
                (sport == "swim" ? .distanceSwimming : .distanceWalkingRunning)
            let power: HKQuantityTypeIdentifier = sport == "bike" ? .cyclingPower : .runningPower
            func values(_ metric: HKQuantityTypeIdentifier, _ unit: HKUnit) -> [Double] {
                (samples[metric] ?? []).compactMap { sample in
                    // A point sample belongs to the interval starting at that instant.
                    // A duration sample ending there belongs to the preceding interval.
                    guard sample.startDate < interval.end,
                          sample.endDate > interval.start || sample.startDate == interval.start else { return nil }
                    let value = sample.quantity.doubleValue(for: unit)
                    if metric == distance || metric == .stepCount, sample.endDate > sample.startDate {
                        let overlap = min(interval.end, sample.endDate).timeIntervalSince(max(interval.start, sample.startDate))
                        return value * overlap / sample.endDate.timeIntervalSince(sample.startDate)
                    }
                    return value
                }
            }
            func mean(_ values: [Double]) -> Double? {
                values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
            }
            var pausedAt: Date?
            var paused: TimeInterval = 0
            for event in events {
                switch event.type {
                case .pause, .motionPaused: pausedAt = event.dateInterval.start
                case .resume, .motionResumed:
                    if let start = pausedAt, start < event.dateInterval.start {
                        paused += interval.intersection(with: DateInterval(start: start, end: event.dateInterval.start))?.duration ?? 0
                    }
                    pausedAt = nil
                default: break
                }
            }
            if let start = pausedAt, start < workout.endDate {
                paused += interval.intersection(with: DateInterval(start: start, end: workout.endDate))?.duration ?? 0
            }
            let moving = max(0, interval.duration - paused)
            let meters = values(distance, .meter())
            let length: Double? = meters.isEmpty ? nil : meters.reduce(0, +)
            let heart = values(.heartRate, bpm)
            let steps = values(.stepCount, .count())
            let cadence = sport == "run" && !steps.isEmpty && moving > 0
                ? steps.reduce(0, +) * 60 / moving : mean(values(.cyclingCadence, bpm))
            return WorkoutLap(
                id: UUID(), activityId: activity.id, lapIndex: index,
                elapsedTime: Int(interval.duration.rounded()), movingTime: Int(moving.rounded()),
                distance: length, averageSpeed: moving > 0 ? length.map { $0 / moving } : nil,
                averageCadence: cadence, averageWatts: mean(values(power, .watt())),
                averageHeartrate: mean(heart), maxHeartrate: heart.max()
            )
        }
        let (splits, recorded) = SegmentSelection.buildLaps(
            workout: workoutInterval, events: markers.map(\.dateInterval)
        ) { metrics(for: $0, index: $1, sport: sport) }
        let selection = SegmentSelection.select(
            workout: workoutInterval, activities: activityIntervals,
            segmentEvents: segmentEvents.map(\.dateInterval), markerEvents: markerEvents.map(\.dateInterval),
            laps: laps.isEmpty ? [] : recorded
        )
        let segments = selection.parts.enumerated().map { index, part in
            var segmentSport = sport
            if workout.workoutActivityType == .swimBikeRun, selection.source == .workoutActivities,
               let leg = activities.first(where: { $0.startDate == part.interval.start }) {
                segmentSport = Self.classify(leg.workoutConfiguration.activityType).1
            }
            let values = part.lap ?? metrics(for: part.interval, index: index, sport: segmentSport)
            return RecordedSegment(
                metrics: values, source: selection.source.rawValue,
                startOffset: part.interval.start.timeIntervalSince(workout.startDate), label: part.label
            )
        }
        let structure = await HealthKitStructure(workout: workout, source: selection.source)
        return HealthKitUpload(
            pWorkout: activity, pLaps: splits, pDelete: activity.isDeleted, pSegments: segments, pStructure: structure
        )
    }

    private func route(predicate: NSPredicate) async throws -> String? {
        let query = HKSampleQueryDescriptor(predicates: [.workoutRoute(predicate)], sortDescriptors: [])
        let routes = try await query.result(for: store)
        var encoded = ""
        var lat = 0, lon = 0
        for route in routes.sorted(by: { $0.startDate < $1.startDate }) {
            let batches = AsyncThrowingStream<[CLLocation], Error> { continuation in
                let reader = HKWorkoutRouteQuery(route: route) { _, points, done, error in
                    if let error { continuation.finish(throwing: error); return }
                    if let points { continuation.yield(points) }
                    if done { continuation.finish() }
                }
                store.execute(reader)
            }
            for try await points in batches {
                for point in points where point.horizontalAccuracy >= 0 {
                    let x = Int((point.coordinate.latitude * 100_000).rounded())
                    let y = Int((point.coordinate.longitude * 100_000).rounded())
                    for delta in [x - lat, y - lon] {
                        var value = delta < 0 ? ~(delta << 1) : delta << 1
                        while value >= 32 {
                            encoded.unicodeScalars.append(UnicodeScalar(63 + (value & 31 | 32))!)
                            value >>= 5
                        }
                        encoded.unicodeScalars.append(UnicodeScalar(63 + value)!)
                    }
                    lat = x
                    lon = y
                }
            }
        }
        return encoded.isEmpty ? nil : encoded
    }

    static func classify(_ type: HKWorkoutActivityType) -> (String, String) {
        switch type {
        case .running: return ("running", "run")
        case .cycling: return ("cycling", "bike")
        case .swimming: return ("swimming", "swim")
        case .traditionalStrengthTraining: return ("traditionalStrengthTraining", "strength")
        case .functionalStrengthTraining: return ("functionalStrengthTraining", "strength")
        case .coreTraining: return ("coreTraining", "strength")
        case .walking: return ("walking", "other")
        case .hiking: return ("hiking", "other")
        case .yoga: return ("yoga", "other")
        case .rowing: return ("rowing", "other")
        case .highIntensityIntervalTraining: return ("HIIT", "other")
        case .pilates: return ("pilates", "other")
        case .elliptical: return ("elliptical", "other")
        case .swimBikeRun: return ("triathlon", "other")
        case .soccer: return ("soccer", "other")
        case .basketball: return ("basketball", "other")
        case .tennis: return ("tennis", "other")
        case .climbing: return ("climbing", "other")
        case .crossTraining: return ("cross training", "other")
        case .mindAndBody: return ("mind and body", "other")
        case .flexibility: return ("flexibility", "other")
        case .downhillSkiing: return ("downhill skiing", "other")
        case .crossCountrySkiing: return ("cross-country skiing", "other")
        case .snowboarding: return ("snowboarding", "other")
        case .other: return ("other", "other")
        default: return ("Workout \(type.rawValue)", "other")
        }
    }
}
