import WidgetKit
import SwiftUI
import MapKit
import ActivityKit
import AppIntents

@main
struct SatchelWidgets: WidgetBundle {
    var body: some Widget {
        TravelTimeWidget()
        NavLiveActivity()
    }
}

// MARK: - Travel time home (or to work)
// Long-press the widget > Edit Widget to choose where to (Home, Work, or Work on weekday
// mornings and Home otherwise) and how (car with traffic, public transport or walking). All
// times come from Apple Maps on the phone: free, no call to Satchel's server.

enum TravelTarget: String, AppEnum {
    case auto, home, work
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Destination"
    static var caseDisplayRepresentations: [TravelTarget: DisplayRepresentation] = [
        .auto: "Work on weekday mornings, else Home", .home: "Home", .work: "Work",
    ]
}

enum TravelMode: String, AppEnum {
    case car, transit, walk
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Travel by"
    static var caseDisplayRepresentations: [TravelMode: DisplayRepresentation] = [
        .car: "Car", .transit: "Public transport", .walk: "Walk",
    ]
    var transport: MKDirectionsTransportType { self == .car ? .automobile : self == .transit ? .transit : .walking }
    var note: String { self == .car ? "by car, with traffic" : self == .transit ? "by public transport" : "walking" }
    var symbol: String { self == .car ? "car.fill" : self == .transit ? "tram.fill" : "figure.walk" }
}

struct TravelConfig: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Travel time"
    static var description = IntentDescription("Where to and how.")
    @Parameter(title: "Destination", default: .auto) var target: TravelTarget
    @Parameter(title: "Travel by", default: .car) var mode: TravelMode
    init() {}
    init(target: TravelTarget, mode: TravelMode) { self.target = target; self.mode = mode }
}

struct TravelEntry: TimelineEntry {
    let date: Date
    let to: String
    let minutes: Int?
    let note: String
    var symbol: String = "car.fill"
}

struct TravelProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> TravelEntry { TravelEntry(date: .now, to: "Home", minutes: 18, note: "by car") }
    func snapshot(for configuration: TravelConfig, in context: Context) async -> TravelEntry { placeholder(in: context) }

    func timeline(for configuration: TravelConfig, in context: Context) async -> Timeline<TravelEntry> {
        Timeline(entries: [await load(configuration)], policy: .after(.now.addingTimeInterval(15 * 60)))
    }

    static func pick(_ target: TravelTarget, home: Bool, work: Bool, date: Date = .now, calendar: Calendar = .current) -> TravelTarget {
        switch target {
        case .home: return .home
        case .work: return .work
        case .auto:
            let morning = !calendar.isDateInWeekend(date) && calendar.component(.hour, from: date) < 11
            return morning && work ? .work : .home
        }
    }

    private func load(_ c: TravelConfig) async -> TravelEntry {
        let s = SharedBox.load()
        let which = Self.pick(c.target, home: s.home != nil, work: s.work != nil)
        let target = which == .work ? s.work : s.home
        let name = which == .work ? "Work" : "Home"
        guard let target else { return TravelEntry(date: .now, to: name, minutes: nil, note: "Set \(name) in Satchel Maps", symbol: c.mode.symbol) }
        let here = CLLocationManager().location?.coordinate ?? s.here?.coordinate
        guard let here else { return TravelEntry(date: .now, to: name, minutes: nil, note: "Open Satchel Maps once", symbol: c.mode.symbol) }
        let req = MKDirections.Request()
        req.source = MKMapItem(placemark: MKPlacemark(coordinate: here))
        req.destination = MKMapItem(placemark: MKPlacemark(coordinate: target.coordinate))
        req.transportType = c.mode.transport
        req.departureDate = .now
        guard let eta = try? await MKDirections(request: req).calculateETA() else {
            return TravelEntry(date: .now, to: name, minutes: nil, note: c.mode == .transit ? "No public transport route right now" : "No route right now", symbol: c.mode.symbol)
        }
        let mins = Int((eta.expectedTravelTime / 60).rounded())
        var note = mins <= 2 ? "You're there" : c.mode.note
        if c.mode == .transit, mins > 2 { note += ", leave by \(eta.expectedDepartureDate.formatted(date: .omitted, time: .shortened))" }
        return TravelEntry(date: .now, to: name, minutes: mins, note: note, symbol: c.mode.symbol)
    }
}

struct TravelTimeWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "SatchelTravelTime", intent: TravelConfig.self, provider: TravelProvider()) { e in
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 4) {
                    Label(e.to, systemImage: e.to == "Work" ? "briefcase.fill" : "house.fill").font(.caption.bold()).foregroundStyle(.teal)
                    Spacer(minLength: 0)
                    Image(systemName: e.symbol).font(.caption2).foregroundStyle(.secondary)
                }
                if let m = e.minutes {
                    Text(m >= 60 ? "\(m / 60) h \(m % 60) min" : "\(m) min").font(.title.bold()).minimumScaleFactor(0.6)
                }
                Text(e.note).font(.caption2).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .containerBackground(.fill.tertiary, for: .widget)
            .widgetURL(URL(string: "chow://maps/\(e.to.lowercased())"))
        }
        .configurationDisplayName("Travel time")
        .description("How long to get home or to work, by car, public transport or on foot. Long-press > Edit Widget to choose.")
        .supportedFamilies([.systemSmall, .accessoryRectangular, .accessoryInline])
    }
}

// MARK: - Navigation Live Activity

struct NavLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: NavActivityAttributes.self) { ctx in
            HStack(spacing: 12) {
                Image(systemName: ctx.state.symbol).font(.title).foregroundStyle(.teal)
                VStack(alignment: .leading, spacing: 2) {
                    Text(ctx.state.instruction).font(.headline).lineLimit(2)
                    Text("in \(dist(ctx.state.metres)) · arrive \(ctx.state.arrival, style: .time)").font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding()
            .activityBackgroundTint(Color(.systemBackground).opacity(0.85))
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Image(systemName: ctx.state.symbol).font(.title2).foregroundStyle(.teal) }
                DynamicIslandExpandedRegion(.trailing) { Text(ctx.state.arrival, style: .time).font(.headline) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading) {
                        Text(ctx.state.instruction).font(.headline).lineLimit(2)
                        Text("in \(dist(ctx.state.metres)) · to \(ctx.attributes.destination)").font(.caption).foregroundStyle(.secondary)
                    }
                }
            } compactLeading: {
                Image(systemName: ctx.state.symbol).foregroundStyle(.teal)
            } compactTrailing: {
                Text(dist(ctx.state.metres)).font(.caption.monospacedDigit())
            } minimal: {
                Image(systemName: ctx.state.symbol).foregroundStyle(.teal)
            }
            .widgetURL(URL(string: "chow://maps"))
        }
    }
}

private func dist(_ m: Double) -> String { m >= 1000 ? String(format: "%.1f km", m / 1000) : "\(Int((m / 10).rounded()) * 10) m" }
