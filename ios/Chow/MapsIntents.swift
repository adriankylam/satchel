import AppIntents
import CoreLocation

// Siri and Shortcuts: "Directions home in Satchel", "Where did I park in Satchel",
// "Next departure in Satchel". Directions open the app's Maps tab; the other two just answer.

struct DirectionsHomeIntent: AppIntent {
    static var title: LocalizedStringResource = "Directions home"
    static var description = IntentDescription("Opens Satchel Maps with directions home.")
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        MapsRouter.shared.action = "home"
        return .result()
    }
}

struct DirectionsWorkIntent: AppIntent {
    static var title: LocalizedStringResource = "Directions to work"
    static var description = IntentDescription("Opens Satchel Maps with directions to work.")
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        MapsRouter.shared.action = "work"
        return .result()
    }
}

struct WhereParkedIntent: AppIntent {
    static var title: LocalizedStringResource = "Where did I park?"
    static var description = IntentDescription("Says where you parked the car, as saved in Satchel Maps.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let current = ParkedCar.current else { return .result(dialog: "There's no parked car saved in Satchel.") }
        let (car, when) = current
        let place = try? await CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: car.lat, longitude: car.lng)).first
        let street = [place?.subThoroughfare, place?.thoroughfare].compactMap { $0 }.joined(separator: " ")
        let whereText = [street, place?.locality ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")
        let since = when.map { " since \($0.formatted(date: .omitted, time: .shortened))" } ?? ""
        return .result(dialog: "Your car is \(whereText.isEmpty ? "where you saved it" : "near \(whereText)")\(since).")
    }
}

struct SatchelShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: DirectionsHomeIntent(), phrases: ["Directions home in \(.applicationName)", "Take me home with \(.applicationName)"],
                    shortTitle: "Directions home", systemImageName: "house.fill")
        AppShortcut(intent: DirectionsWorkIntent(), phrases: ["Directions to work in \(.applicationName)"],
                    shortTitle: "Directions to work", systemImageName: "briefcase.fill")
        AppShortcut(intent: WhereParkedIntent(), phrases: ["Where did I park in \(.applicationName)", "Find my car in \(.applicationName)"],
                    shortTitle: "Where's my car", systemImageName: "car.fill")
    }
}
