import SwiftUI
import MapKit
import CoreLocation
import WidgetKit

/// One thing on the map: a search result, a saved place or a dropped pin.
struct Place: Identifiable, Hashable {
    let id = UUID()
    var name: String
    var address: String
    let coordinate: CLLocationCoordinate2D
    var savedId: String? = nil
    var list: String? = nil
    var rating: Double? = nil
    var ratings: Int? = nil
    var price: String? = nil
    var openNow: Bool? = nil
    var phone: String? = nil
    var website: URL? = nil
    var isPin = false
    static func == (a: Place, b: Place) -> Bool { a.id == b.id }
    func hash(into h: inout Hasher) { h.combine(id) }

    init(name: String, address: String, coordinate: CLLocationCoordinate2D) {
        self.name = name; self.address = address; self.coordinate = coordinate
    }
    init(_ item: MKMapItem) {
        self.init(name: item.name ?? "Place", address: Place.address(item.placemark), coordinate: item.placemark.coordinate)
        phone = item.phoneNumber
        website = item.url
    }
    init(_ p: SavedPlace) {
        self.init(name: Place.label(p), address: p.address ?? "", coordinate: CLLocationCoordinate2D(latitude: p.lat ?? 0, longitude: p.lng ?? 0))
        savedId = p.id; list = p.list
    }
    init(_ f: FoundPlace) {
        self.init(name: f.name, address: f.address ?? "", coordinate: CLLocationCoordinate2D(latitude: f.lat ?? 0, longitude: f.lng ?? 0))
        rating = f.rating; ratings = f.ratings; price = f.price; openNow = f.openNow
    }

    static func address(_ p: MKPlacemark) -> String {
        let street = [p.subThoroughfare, p.thoroughfare].compactMap { $0 }.joined(separator: " ")
        return [street.isEmpty ? nil : street, p.locality].compactMap { $0 }.joined(separator: ", ")
    }

    struct Named: Hashable { let list: String; let name: String; let icon: String }
    static let labels: [Named] = [
        Named(list: "_home", name: "Home", icon: "house.fill"), Named(list: "_work", name: "Work", icon: "briefcase.fill"),
        Named(list: "_gym", name: "Gym", icon: "dumbbell.fill"), Named(list: "_school", name: "School", icon: "graduationcap.fill"),
    ]
    static func label(_ p: SavedPlace) -> String { labels.first { $0.list == p.list }?.name ?? p.name }
    static func icon(_ list: String?) -> String { labels.first { $0.list == list }?.icon ?? "heart.fill" }
}

/// Things to search for with one tap, in the part of the map you're looking at.
struct Chip: Hashable {
    let title: String
    let icon: String
    let query: String
    static let coffee = Chip(title: "Coffee", icon: "cup.and.saucer", query: "coffee")
    static let food = Chip(title: "Food", icon: "fork.knife", query: "restaurants")
    static let groceries = Chip(title: "Groceries", icon: "cart", query: "grocery store")
    static let asian = Chip(title: "Asian groceries", icon: "basket", query: "asian grocery store")
    static let petrol = Chip(title: "Petrol", icon: "fuelpump", query: "petrol station")
    static let toilets = Chip(title: "Toilets", icon: "toilet", query: "public toilet")
    static let all: [Chip] = [
        coffee, food, groceries, asian, petrol,
        Chip(title: "Parking", icon: "parkingsign", query: "parking"),
        Chip(title: "Stations", icon: "tram", query: "train station"),
        Chip(title: "Pharmacy", icon: "cross.case", query: "pharmacy"),
        toilets,
        Chip(title: "ATMs", icon: "banknote", query: "ATM"),
    ]
    static let along: [Chip] = [petrol, coffee, food, groceries, asian, toilets]
}

/// Search filters (Google, through Satchel: Apple's search can't filter).
struct Filters: Equatable {
    var openNow = false
    var minRating = 0
    var price: Set<Int> = []
    var on: Bool { openNow || minRating > 0 || !price.isEmpty }
}

/// What's being routed: where from (nil = here), the stops on the way and the destination.
struct Trip: Equatable {
    var stops: [Place]
    var mode = "drive"
    var avoidTolls = true   // Adrian: avoid tolls by default
    var avoidHighways = false
    var prefer = ""
    var only: Set<String> = []
    var when: Date? = nil
    var arrive = false
}

/// Everything the Maps tab knows and does; the views only draw it.
@MainActor
final class MapsModel: ObservableObject {
    @Published var results: [Place] = []
    /// The results are places along the route: tapping one adds it as a stop.
    @Published var alongResults = false
    /// The list under "Along the way" in the directions sheet (tap Add to make one a stop).
    @Published var alongList: [Place] = []
    @Published var alongChip: String?
    @Published var alongBusy = false
    @Published var saved: [SavedPlace] = []
    @Published var selected: Place?
    @Published var problem: String?
    @Published var lastQuery = ""
    @Published var filters = Filters()
    @Published var region: MKCoordinateRegion?
    @Published var searchedRegion: MKCoordinateRegion?
    @Published var recents: [String] = UserDefaults.standard.stringArray(forKey: "maps.recent") ?? []
    @Published var viewed: [SharedPoint] = (try? JSONDecoder().decode([SharedPoint].self, from: UserDefaults.standard.data(forKey: "maps.viewed") ?? Data())) ?? []

    // Directions
    @Published var trip: Trip?
    @Published var legs: [MKRoute] = []
    @Published var alternatives: [MKRoute] = []
    @Published var transit: [TransitRoute] = []
    @Published var transitLine: [CLLocationCoordinate2D] = []
    @Published var parkRide: [ParkRide] = []
    @Published var routing = false

    var link: PairLink?
    var household: String?
    var api: APIClient? { link.map { APIClient(link: $0) } }

    // MARK: Saved places

    func loadSaved() async {
        guard let api else { return }
        saved = (try? await api.savedPlaces(household: household)) ?? saved
        // Home and Work for the Travel time widget.
        let point = { (list: String) -> SharedPoint? in
            guard let p = self.saved.first(where: { $0.list == list }), let lat = p.lat, let lng = p.lng else { return nil }
            return SharedPoint(name: Place.label(p), lat: lat, lng: lng)
        }
        SharedBox.update { $0.home = point("_home"); $0.work = point("_work") }
        WidgetCenter.shared.reloadAllTimelines()
    }

    func savedPlace(_ list: String) -> Place? { saved.first { $0.list == list && $0.lat != nil }.map(Place.init) }

    func save(_ place: Place, list: String, name: String? = nil) async {
        guard let api else { return }
        do {
            try await api.savePlace(household: household, list: list, name: name ?? place.name, address: place.address, lat: place.coordinate.latitude, lng: place.coordinate.longitude)
            await loadSaved()
            problem = nil
        } catch { problem = "Couldn't save: \(error.localizedDescription)" }
    }

    func rename(_ place: Place, to name: String) async {
        let name = name.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        if let id = place.savedId, let api {
            do { try await api.renamePlace(id, name: name); await loadSaved() } catch { problem = "Couldn't rename: \(error.localizedDescription)" }
        }
        if selected?.id == place.id { selected?.name = name }
    }

    // MARK: Search

    /// Apple's search (free) in the visible part of the map; with filters on, Google's through Satchel.
    func search(_ text: String, around: MKCoordinateRegion? = nil) async {
        let q = text.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return }
        problem = nil
        lastQuery = q
        alongResults = false
        remember(q)
        let area = around ?? region
        searchedRegion = area
        if filters.on, let api, let c = area?.center {
            do {
                results = try await api.searchFiltered(q, near: c, open: filters.openNow, minRating: filters.minRating, price: Array(filters.price).sorted())
                    .filter { $0.lat != nil }.map(Place.init)
                if results.isEmpty { problem = "Nothing matches those filters." }
            } catch { problem = "Search failed: \(error.localizedDescription)" }
            return
        }
        let req = MKLocalSearch.Request()
        req.naturalLanguageQuery = q
        if let area { req.region = area }
        do {
            let items = try await MKLocalSearch(request: req).start().mapItems
            results = items.map(Place.init)
            if results.count == 1 { select(results[0]) }
        } catch { results = []; problem = "Nothing found for \(q)." }
    }

    /// A tapped suggestion: one place opens straight away, a kind of place ("coffee") shows them all.
    func choose(_ c: MKLocalSearchCompletion) async -> Place? {
        problem = nil
        remember(c.title)
        do {
            let items = try await MKLocalSearch(request: MKLocalSearch.Request(completion: c)).start().mapItems
            results = items.map(Place.init)
            if let one = results.first, results.count == 1 || !c.subtitle.isEmpty { select(one); return one }
        } catch { problem = "Couldn't find \(c.title)." }
        return nil
    }

    func select(_ p: Place) {
        selected = p
        // Recently viewed places, for the empty search box.
        viewed.removeAll { $0.name == p.name && abs($0.lat - p.coordinate.latitude) < 0.0005 }
        viewed.insert(SharedPoint(name: p.name, lat: p.coordinate.latitude, lng: p.coordinate.longitude), at: 0)
        viewed = Array(viewed.prefix(8))
        UserDefaults.standard.set(try? JSONEncoder().encode(viewed), forKey: "maps.viewed")
    }

    private func remember(_ q: String) {
        recents.removeAll { $0.caseInsensitiveCompare(q) == .orderedSame }
        recents.insert(q, at: 0)
        recents = Array(recents.prefix(8))
        UserDefaults.standard.set(recents, forKey: "maps.recent")
    }

    func forgetRecents() {
        recents = []; viewed = []
        UserDefaults.standard.removeObject(forKey: "maps.recent")
        UserDefaults.standard.removeObject(forKey: "maps.viewed")
    }

    /// "Search this area": the map has moved well away from where the last search looked.
    var areaMoved: Bool {
        guard !lastQuery.isEmpty, !results.isEmpty, let a = searchedRegion, let b = region else { return false }
        let moved = CLLocation(latitude: a.center.latitude, longitude: a.center.longitude).distance(from: CLLocation(latitude: b.center.latitude, longitude: b.center.longitude))
        let size = max(a.span.latitudeDelta, b.span.latitudeDelta) * 111_000
        return moved > size * 0.35 || abs(a.span.latitudeDelta - b.span.latitudeDelta) > a.span.latitudeDelta * 0.6
    }

    /// Places along the route: Google's search along the route (through Satchel), or if that
    /// isn't available, Apple's search around points spread along it. Kept if within 800 m.
    func searchAlong(_ chip: Chip) async {
        let line = legs.isEmpty ? transitLine : legs.flatMap { coords($0.polyline) }
        guard line.count > 1 else { return }
        alongChip = chip.title
        alongBusy = true
        defer { alongBusy = false }
        problem = nil
        var found: [Place] = []
        // Google: the route as an encoded polyline, thinned to keep the request small.
        let step = max(1, line.count / 300)
        let thin = stride(from: 0, to: line.count, by: step).map { line[$0] } + [line[line.count - 1]]
        if let api, let places = try? await api.searchAlong(chip.query, polyline: Polyline.encode(thin)) {
            found = places.filter { $0.lat != nil }.map(Place.init)
        }
        if found.isEmpty {
            // Apple: up to 8 searches around points along the route.
            let n = min(8, max(2, line.count / 50))
            var seen = Set<String>()
            for k in 0..<n {
                let c = line[min(line.count - 1, k * (line.count - 1) / max(1, n - 1))]
                let req = MKLocalSearch.Request()
                req.naturalLanguageQuery = chip.query
                req.resultTypes = .pointOfInterest
                req.region = MKCoordinateRegion(center: c, latitudinalMeters: 4000, longitudinalMeters: 4000)
                guard let items = try? await MKLocalSearch(request: req).start().mapItems else { continue }
                for item in items {
                    let key = "\(item.name ?? "")\(Int(item.placemark.coordinate.latitude * 1e4))"
                    if seen.insert(key).inserted { found.append(Place(item)) }
                }
            }
        }
        let sample = stride(from: 0, to: line.count, by: max(1, line.count / 400)).map { CLLocation(latitude: line[$0].latitude, longitude: line[$0].longitude) }
        found = found.filter { p in
            let at = CLLocation(latitude: p.coordinate.latitude, longitude: p.coordinate.longitude)
            return sample.contains { $0.distance(from: at) < 800 }
        }
        alongList = Array(found.prefix(15))
        results = alongList
        lastQuery = ""
        alongResults = true
        if alongList.isEmpty { problem = "No \(chip.title.lowercased()) close to this route." }
    }

    // MARK: Directions

    func directions(to place: Place) {
        // The parked car: walk back to it.
        trip = Trip(stops: [place], mode: place.list == "_parked" ? "walk" : trip?.mode ?? "drive")
        selected = nil
        Task { await route() }
    }

    /// Works out the route for `trip`: Apple for car and walking (leg by leg through the stops),
    /// Satchel (Google + PTV) for public transport.
    func route(from here: CLLocation? = nil) async {
        guard let trip, !trip.stops.isEmpty else { return }
        routing = true
        defer { routing = false }
        legs = []; alternatives = []; transit = []; transitLine = []; parkRide = []; problem = nil
        if trip.mode == "transit" {
            guard let api, let from = here?.coordinate ?? CLLocationManager().location?.coordinate else { problem = "Turn on location to get public transport routes."; return }
            do {
                transit = try await api.transit(from: from, to: trip.stops.last!.coordinate, prefer: trip.prefer, only: Array(trip.only).sorted(), at: trip.when, arrive: trip.arrive)
                if let first = transit.first { transitLine = first.polyline.map(Polyline.decode) ?? [] }
                if transit.isEmpty { problem = "No public transport routes found." }
            } catch { problem = "No public transport routes: \(error.localizedDescription)" }
            return
        }
        var from = here.map { MKMapItem(placemark: MKPlacemark(coordinate: $0.coordinate)) } ?? MKMapItem.forCurrentLocation()
        var start = trip.when
        for (i, stop) in trip.stops.enumerated() {
            let req = MKDirections.Request()
            req.source = from
            req.destination = MKMapItem(placemark: MKPlacemark(coordinate: stop.coordinate))
            req.transportType = trip.mode == "walk" ? .walking : .automobile
            if trip.mode == "drive" {
                req.tollPreference = trip.avoidTolls ? .avoid : .any
                req.highwayPreference = trip.avoidHighways ? .avoid : .any
            }
            if trip.stops.count == 1 {
                req.requestsAlternateRoutes = true
                if trip.arrive, let when = trip.when { req.arrivalDate = when } else if let when = trip.when { req.departureDate = when }
            } else if let s = start { req.departureDate = s }
            do {
                let routes = try await MKDirections(request: req).calculate().routes
                guard let best = routes.first else { throw MKError(.directionsNotFound) }
                legs.append(best)
                if trip.stops.count == 1 { alternatives = Array(routes.dropFirst()) }
                start = start.map { $0.addingTimeInterval(best.expectedTravelTime) }
            } catch {
                problem = "No route to \(stop.name)" + (i > 0 ? " (stop \(i + 1))" : "") + "."
                legs = []
                return
            }
            from = MKMapItem(placemark: MKPlacemark(coordinate: stop.coordinate))
        }
    }

    func useAlternative(_ r: MKRoute) {
        guard legs.count == 1 else { return }
        alternatives.removeAll { $0 === r }
        alternatives.insert(legs[0], at: 0)
        legs = [r]
    }

    func addStop(_ p: Place) {
        guard var t = trip else { return }
        guard t.stops.count < 9 else { problem = "Up to 8 stops on the way."; return }
        // A stop on the way goes before the destination.
        t.stops.insert(p, at: max(0, t.stops.count - 1))
        trip = t
        selected = nil
        if alongResults { results.removeAll { $0.id == p.id }; alongList.removeAll { $0.id == p.id } }
        Task { await route() }
    }

    func removeStop(_ p: Place) {
        guard var t = trip, t.stops.count > 1 else { return }
        t.stops.removeAll { $0.id == p.id }
        trip = t
        Task { await route() }
    }

    func moveStops(_ from: IndexSet, _ to: Int) {
        guard var t = trip else { return }
        t.stops.move(fromOffsets: from, toOffset: to)
        trip = t
        Task { await route() }
    }

    func endTrip() { alongResults = false; alongList = []; alongChip = nil; trip = nil; legs = []; alternatives = []; transit = []; transitLine = []; parkRide = [] }

    /// Drive to a train station, park, then the train (PTV stations, Google times).
    func findParkRide() async {
        guard let api, let dest = trip?.stops.last, let from = CLLocationManager().location?.coordinate else { problem = "Turn on location first."; return }
        routing = true
        defer { routing = false }
        do {
            parkRide = try await api.parkRide(from: from, to: dest.coordinate)
            if parkRide.isEmpty { problem = "No stations with a good train from here." }
        } catch { problem = "Couldn't plan drive and ride: \(error.localizedDescription)" }
    }

    var totalTime: TimeInterval { legs.reduce(0) { $0 + $1.expectedTravelTime } }
    var totalDistance: CLLocationDistance { legs.reduce(0) { $0 + $1.distance } }
}

func coords(_ line: MKPolyline) -> [CLLocationCoordinate2D] {
    var out = [CLLocationCoordinate2D](repeating: kCLLocationCoordinate2DInvalid, count: line.pointCount)
    line.getCoordinates(&out, range: NSRange(location: 0, length: line.pointCount))
    return out
}

/// What Siri, a widget or a chow://maps link asked the Maps tab to do.
@MainActor
final class MapsRouter: ObservableObject {
    static let shared = MapsRouter()
    /// "open", "home", "work", "parked"
    @Published var action: String?

    func handle(_ url: URL) -> Bool {
        guard url.scheme == "chow", url.host == "maps" else { return false }
        let what = url.pathComponents.dropFirst().first ?? "open"
        action = ["home", "work", "parked", "gym", "school"].contains(what) ? what : "open"
        return true
    }
}
