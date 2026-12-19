import SwiftUI
import MapKit
import CoreLocation
import WidgetKit

/// Maps tab: Apple's map (free with MapKit) with traffic, satellite and 3D; search on the phone
/// (Apple) or with filters (Google, through Satchel); long-press anywhere for a pin; place cards
/// with Look Around, photos and reviews, nearby PTV departures; directions by car, public
/// transport (Satchel: Google + PTV) or walking, with stops, options and spoken turn-by-turn.
struct MapsView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var store: Store
    @StateObject private var model = MapsModel()
    @StateObject private var here = Here()
    @StateObject private var completer = Completer()
    @StateObject private var nav = Navigator()
    @StateObject private var sharer = LiveSharer()
    @ObservedObject private var router = MapsRouter.shared
    @State private var camera: MapCameraPosition = .userLocation(fallback: .region(MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: -37.7783, longitude: 145.0167), latitudinalMeters: 3000, longitudinalMeters: 3000)))
    @State private var query = ""
    @FocusState private var searching: Bool
    @State private var feature: MapFeature?
    @State private var pin: Place?
    @State private var parked: SharedPoint? = ParkedCar.current?.0
    @AppStorage("maps.satellite") private var satellite = false
    @AppStorage("maps.traffic") private var traffic = true
    @AppStorage("maps.look") private var look = "auto"
    @AppStorage("maps.flat") private var flat = false
    @State private var lastHereSaved = Date.distantPast
    @State private var panelBig = false

    enum Sheet: Identifiable, Hashable {
        case place(Place), trip
        var id: String { switch self { case .place(let p): return p.id.uuidString; case .trip: return "trip" } }
    }

    /// One sheet at a time: a place's card, or the directions.
    private var sheet: Binding<Sheet?> {
        Binding(get: {
            if let p = model.selected { return .place(p) }
            if model.trip != nil && !nav.active { return .trip }
            return nil
        }, set: { v in
            if v == nil {
                if model.selected != nil { model.selected = nil } else if !nav.active { model.endTrip() }
            }
        })
    }

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                styled(map)
                VStack(spacing: 8) {
                    if nav.active { NavBanner(nav: nav, sharer: sharer, onShare: shareETA, onEnd: endNav) }
                    else { searchBar }
                    if let problem = model.problem {
                        Text(problem).font(.footnote).padding(8).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 8))
                            .onTapGesture { model.problem = nil }
                    }
                    if model.areaMoved && !nav.active {
                        Button { Task { await model.search(model.lastQuery) } } label: {
                            Label("Search this area", systemImage: "arrow.clockwise").font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 14).padding(.vertical, 8).background(.thickMaterial, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12).padding(.top, 8)
            }
            .overlay(alignment: .bottom) { if sheet.wrappedValue == nil { bottomBars } }
            // The place card or directions sit in a panel on the map (not a sheet), so the tab bar stays.
            .overlay {
                if let s = sheet.wrappedValue {
                    MapPanel(big: $panelBig, onClose: { withAnimation(.snappy) { sheet.wrappedValue = nil } }) {
                        switch s {
                        case .place(let p):
                            PlaceSheet(place: p, model: model, here: here.location, parked: isParked(p), onDirections: { model.directions(to: p) },
                                       onAddStop: { model.addStop(p) }, onClearParked: { ParkedCar.clear(); parked = nil; model.selected = nil })
                        case .trip:
                            TripSheet(model: model, here: here.location, onStart: startNav)
                        }
                    }
                    .id(s.id)
                    .transition(.move(edge: .bottom))
                }
            }
            .animation(.snappy, value: sheet.wrappedValue?.id)
            .onChange(of: sheet.wrappedValue?.id) { _, _ in panelBig = false }
            .toolbar(.hidden, for: .navigationBar)
            .task {
                model.link = session.link
                model.household = store.household
                sharer.api = model.api
                sharer.eta = { [weak n = self.nav] in n?.active == true ? n?.arrival : nil }
                nav.reroute = { [weak m = self.model] at, stops in
                    guard let model = m, var t = model.trip else { return [] }
                    t.stops = stops
                    model.trip = t
                    await model.route(from: at)
                    return model.legs
                }
                here.onUpdate = { loc in
                    nav.update(loc)
                    sharer.update(loc)
                    // Where you are, for the widgets (every 5 minutes at most).
                    if Date().timeIntervalSince(lastHereSaved) > 300 {
                        lastHereSaved = Date()
                        SharedBox.update { $0.here = SharedPoint(name: "Here", lat: loc.coordinate.latitude, lng: loc.coordinate.longitude) }
                    }
                }
                here.start()
                await model.loadSaved()
                act(router.action)
            }
            .onChange(of: router.action) { _, a in act(a) }
            .onChange(of: model.legs) { _, legs in
                if !legs.isEmpty, !nav.active { camera = .rect(legs.map(\.polyline.boundingMapRect).reduce(MKMapRect.null) { $0.union($1) }.insetBy(dx: -900, dy: -900)) }
            }
            .onChange(of: model.results) { _, r in if r.count > 1 { camera = .automatic } }
        }
    }

    // MARK: The map

    @ViewBuilder private func styled<V: View>(_ v: V) -> some View {
        switch look {
        case "dark": v.environment(\.colorScheme, .dark)
        case "light": v.environment(\.colorScheme, .light)
        default: v
        }
    }

    private var map: some View {
        MapReader { proxy in
            Map(position: $camera, selection: $feature) {
                UserAnnotation()
                ForEach(model.saved.filter { $0.lat != nil }) { p in
                    Annotation(Place.label(p), coordinate: CLLocationCoordinate2D(latitude: p.lat!, longitude: p.lng!)) {
                        dot(Place.icon(p.list), .teal) { model.select(Place(p)) }
                    }
                }
                ForEach(model.results) { p in
                    Annotation(p.name, coordinate: p.coordinate) {
                        dot(model.alongResults ? "plus" : p.rating.map { _ in "star.fill" } ?? "mappin", .red) {
                            if model.alongResults && model.trip != nil { model.addStop(p); model.problem = "\(p.name) added as a stop." } else { model.select(p) }
                        }
                    }
                }
                if let pin {
                    Annotation(pin.name, coordinate: pin.coordinate) { dot("mappin", .orange) { model.select(pin) } }
                }
                if let parked {
                    Annotation("Parked car", coordinate: parked.coordinate) {
                        dot("car.fill", .indigo) { model.select(parkedPlace(parked)) }
                    }
                }
                if let trip = model.trip, trip.stops.count > 1 {
                    ForEach(Array(trip.stops.enumerated()), id: \.element.id) { i, s in
                        Marker(s.name, monogram: Text("\(i + 1)"), coordinate: s.coordinate).tint(.teal)
                    }
                }
                ForEach(model.alternatives, id: \.self) { r in MapPolyline(r.polyline).stroke(.gray.opacity(0.6), lineWidth: 5) }
                ForEach(model.legs, id: \.self) { r in MapPolyline(r.polyline).stroke(.teal, lineWidth: 6) }
                if model.transitLine.count > 1 { MapPolyline(coordinates: model.transitLine).stroke(.blue, lineWidth: 6) }
            }
            .mapStyle(satellite ? .hybrid(elevation: flat ? .flat : .realistic, pointsOfInterest: .all, showsTraffic: traffic)
                                : .standard(elevation: flat ? .flat : .realistic, pointsOfInterest: .all, showsTraffic: traffic))
            .mapControls { MapUserLocationButton(); MapCompass(); MapPitchToggle(); MapScaleView() }
            .onMapCameraChange(frequency: .onEnd) { ctx in model.region = ctx.region }
            // Tap a shop, station or landmark on the map: its card, with directions.
            .onChange(of: feature) { _, f in
                guard let f else { return }
                searching = false
                var p = Place(name: f.title ?? "Place", address: "", coordinate: f.coordinate)
                p.isPin = false
                model.select(p)
                feature = nil
            }
            .simultaneousGesture(TapGesture().onEnded { if searching { searching = false } })
            // Long-press anywhere: a pin there, with its address, distance and directions.
            .simultaneousGesture(LongPressGesture(minimumDuration: 0.5).sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .local)).onEnded { v in
                if case .second(true, let drag?) = v, let c = proxy.convert(drag.location, from: .local) { dropPin(c) }
            })
            .overlay(alignment: .trailing) { layers.padding(.trailing, 12) }
        }
    }

    private func dot(_ icon: String, _ color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                .frame(width: 28, height: 28).background(color, in: Circle()).overlay(Circle().stroke(.white, lineWidth: 2)).shadow(radius: 2)
        }
        .buttonStyle(.plain)
    }

    private var layers: some View {
        Menu {
            Section("Map") {
                Toggle("Satellite", isOn: $satellite)
                Toggle("Traffic", isOn: $traffic)
                Toggle("3D buildings and hills", isOn: Binding(get: { !flat }, set: { flat = !$0 }))
                Picker("Look", selection: $look) { Text("Auto").tag("auto"); Text("Light").tag("light"); Text("Dark").tag("dark") }
            }
            Section("Car") {
                Button { if let c = here.location?.coordinate { ParkedCar.set(c); parked = ParkedCar.current?.0 } else { model.problem = "Turn on location first." } } label: { Label("I parked here", systemImage: "car") }
                if let parked { Button { model.select(parkedPlace(parked)); camera = .region(MKCoordinateRegion(center: parked.coordinate, latitudinalMeters: 600, longitudinalMeters: 600)) } label: { Label("Where's my car?", systemImage: "car.fill") } }
            }
            Section("Share my location") {
                if sharer.on && sharer.kind == "here" {
                    Button(role: .destructive) { sharer.stop(); here.background(nav.active) } label: { Label("Stop sharing", systemImage: "location.slash") }
                } else {
                    ForEach([15, 60, 180, 480], id: \.self) { m in
                        Button(m < 60 ? "For \(m) minutes" : m == 60 ? "For 1 hour" : "For \(m / 60) hours") { shareHere(minutes: m) }
                    }
                }
            }
        } label: {
            Image(systemName: "square.3.layers.3d").padding(10).background(.thickMaterial, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder private var bottomBars: some View {
        VStack(spacing: 8) {
            if sharer.on, let url = sharer.url {
                HStack(spacing: 10) {
                    Image(systemName: "location.fill").foregroundStyle(.teal)
                    Text(sharer.kind == "eta" ? "Sharing your arrival time" : "Sharing where you are until \((sharer.until ?? .now).formatted(date: .omitted, time: .shortened))")
                        .font(.footnote).lineLimit(2)
                    Spacer(minLength: 0)
                    ShareLink(item: url) { Image(systemName: "square.and.arrow.up") }
                    Button("Stop") { sharer.stop(); here.background(nav.active) }.buttonStyle(.bordered)
                }
                .padding(12).background(.thickMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
            if nav.active {
                HStack {
                    VStack(alignment: .leading) {
                        Text(nav.arrival, style: .time).font(.title3.bold())
                        Text("arrive · \(distance(nav.remaining)) to go").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button { nav.voice.toggle() } label: { Image(systemName: nav.voice ? "speaker.wave.2.fill" : "speaker.slash.fill") }.buttonStyle(.bordered)
                }
                .padding(12).background(.thickMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
        }
        .padding(.horizontal, 12).padding(.bottom, 8)
    }

    // MARK: Search

    private var searchBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search places", text: $query).submitLabel(.search).focused($searching)
                        .onSubmit { completer.clear(); searching = false; Task { await model.search(query) } }
                        .onChange(of: query) { _, q in completer.update(q, near: here.location) }
                    if !query.isEmpty { Button { query = ""; model.results = []; completer.clear() } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) } }
                    filterMenu
                }
                .padding(12).background(.thickMaterial, in: Capsule())
                if searching || !query.isEmpty {
                    // Leave search: hide the keyboard and the suggestions.
                    Button("Cancel") { searching = false; query = ""; model.results = []; completer.clear() }
                        .padding(.horizontal, 12).padding(.vertical, 10).background(.thickMaterial, in: Capsule())
                }
            }
            if searching && query.isEmpty && (!model.recents.isEmpty || !model.viewed.isEmpty) { recentList }
            else if !suggestions.isEmpty || !completer.items.isEmpty { suggestList }
            chips
        }
    }

    private var filterMenu: some View {
        Menu {
            Toggle("Open now", isOn: $model.filters.openNow)
            Picker("Rating", selection: $model.filters.minRating) { Text("Any rating").tag(0); Text("3.5★ and up").tag(3); Text("4★ and up").tag(4) }
            Section("Price") {
                ForEach(1...4, id: \.self) { n in
                    Toggle(String(repeating: "$", count: n), isOn: Binding(get: { model.filters.price.contains(n) }, set: { on in if on { model.filters.price.insert(n) } else { model.filters.price.remove(n) } }))
                }
            }
            if model.filters.on { Button("Clear filters", role: .destructive) { model.filters = Filters() } }
        } label: {
            Image(systemName: model.filters.on ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle").foregroundStyle(model.filters.on ? .teal : .secondary)
        }
        .onChange(of: model.filters) { _, _ in if !model.lastQuery.isEmpty { Task { await model.search(model.lastQuery) } } }
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack {
                ForEach(Place.labels, id: \.list) { l in
                    if let p = model.savedPlace(l.list) {
                        chip(l.name, l.icon) { open(p) }
                    } else if l.list == "_home" || l.list == "_work" {
                        chip(l.name, l.icon) { model.problem = "Set \(l.name) from a place's card (Save)." }
                    }
                }
                ForEach(Chip.all, id: \.self) { c in
                    chip(c.title, c.icon) { searching = false; query = c.title; Task { await model.search(c.query) } }
                }
                chip("Saved", "heart") { model.results = []; camera = .automatic }
            }
        }
    }

    /// Saved places that match what's typed, shown above Apple's suggestions.
    private var suggestions: [SavedPlace] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard q.count >= 2 else { return [] }
        return Array(model.saved.filter { "\(Place.label($0)) \($0.address ?? "")".lowercased().contains(q) }.prefix(3))
    }

    private var suggestList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(suggestions) { p in
                suggestRow(Place.icon(p.list), Place.label(p), p.address ?? "") {
                    completer.clear(); searching = false; query = Place.label(p); open(Place(p))
                }
            }
            ForEach(completer.items.prefix(6), id: \.self) { c in
                suggestRow("mappin", c.title, c.subtitle) {
                    completer.clear(); searching = false; query = c.title
                    Task { if let p = await model.choose(c) { camera = .region(MKCoordinateRegion(center: p.coordinate, latitudinalMeters: 800, longitudinalMeters: 800)) } }
                }
            }
        }
        .padding(6).background(.thickMaterial, in: RoundedRectangle(cornerRadius: 16))
    }

    /// The empty search box: recent searches and places you looked at.
    private var recentList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(model.recents.prefix(4), id: \.self) { q in
                suggestRow("clock.arrow.circlepath", q, "") { searching = false; query = q; Task { await model.search(q) } }
            }
            ForEach(model.viewed.prefix(4), id: \.self) { v in
                suggestRow("mappin.and.ellipse", v.name, "Viewed") {
                    searching = false
                    open(Place(name: v.name, address: "", coordinate: v.coordinate))
                }
            }
            Button("Clear recents") { model.forgetRecents() }.font(.caption).padding(8)
        }
        .padding(6).background(.thickMaterial, in: RoundedRectangle(cornerRadius: 16))
    }

    private func suggestRow(_ icon: String, _ title: String, _ sub: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).foregroundStyle(.secondary).frame(width: 20)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if !sub.isEmpty { Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8).padding(.vertical, 7).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func chip(_ title: String, _ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Label(title, systemImage: icon).font(.subheadline).padding(.horizontal, 12).padding(.vertical, 7).background(.thickMaterial, in: Capsule()) }
            .buttonStyle(.plain)
    }

    // MARK: Actions

    private func open(_ p: Place) {
        camera = .region(MKCoordinateRegion(center: p.coordinate, latitudinalMeters: 800, longitudinalMeters: 800))
        model.select(p)
    }

    private func dropPin(_ c: CLLocationCoordinate2D) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        searching = false
        var p = Place(name: "Dropped pin", address: "", coordinate: c)
        p.isPin = true
        pin = p
        model.select(p)
        // Its address (Apple, on the phone).
        Task {
            guard let mark = try? await CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: c.latitude, longitude: c.longitude)).first else { return }
            let address = [[mark.subThoroughfare, mark.thoroughfare].compactMap { $0 }.joined(separator: " "), mark.locality ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")
            guard pin?.id == p.id else { return }
            pin?.address = address
            if let name = mark.areasOfInterest?.first ?? mark.name, !name.isEmpty, name != mark.subThoroughfare { pin?.name = name }
            if model.selected?.id == p.id, let pin { model.selected = pin }
        }
    }

    private func parkedPlace(_ p: SharedPoint) -> Place {
        var place = Place(name: "Parked car", address: ParkedCar.current?.1.map { "Since \($0.formatted(date: .abbreviated, time: .shortened))" } ?? "", coordinate: p.coordinate)
        place.list = "_parked"
        return place
    }
    private func isParked(_ p: Place) -> Bool { p.list == "_parked" }

    private func startNav() {
        guard let trip = model.trip, !model.legs.isEmpty else { return }
        nav.start(legs: model.legs, stops: trip.stops, mode: trip.mode)
        here.precise(true)
        here.background(true)
        camera = .userLocation(followsHeading: true, fallback: .automatic)
    }

    private func endNav() {
        // Finished a drive near where you were going: that's where the car is.
        if nav.mode == "drive", let dest = nav.destination, let at = here.location,
           at.distance(from: CLLocation(latitude: dest.coordinate.latitude, longitude: dest.coordinate.longitude)) < 500 {
            ParkedCar.set(at.coordinate)
            parked = ParkedCar.current?.0
        }
        nav.stop()
        if sharer.kind == "eta" { sharer.stop() }
        here.precise(false)
        here.background(sharer.on)
        model.endTrip()
    }

    private func shareETA() {
        Task {
            do {
                let url = try await sharer.start(kind: "eta", minutes: max(30, Int(nav.arrival.timeIntervalSinceNow / 60) + 30), here: here.location, dest: nav.destination, eta: nav.arrival, mode: nav.mode)
                if let url { UIPasteboard.general.url = url; model.problem = "Link copied. It shows where you are and when you'll arrive." }
            } catch { model.problem = "Couldn't share: \(error.localizedDescription)" }
        }
    }

    private func shareHere(minutes: Int) {
        Task {
            do {
                let url = try await sharer.start(kind: "here", minutes: minutes, here: here.location, dest: nil, eta: nil, mode: "")
                here.background(true)
                if let url { UIPasteboard.general.url = url; model.problem = "Link copied. Anyone with it sees where you are until it ends." }
            } catch { model.problem = "Couldn't share: \(error.localizedDescription)" }
        }
    }

    /// Siri, a widget or a link: directions home, to work, or the parked car.
    private func act(_ a: String?) {
        guard let a else { return }
        router.action = nil
        switch a {
        case "parked":
            parked = ParkedCar.current?.0
            if let parked { open(parkedPlace(parked)) } else { model.problem = "No parked car saved." }
        case "home", "work", "gym", "school":
            if let p = model.savedPlace("_" + a) { model.directions(to: p) } else { model.problem = "Set \(a.capitalized) from a place's card first." }
        default: break
        }
    }
}

private func distance(_ m: CLLocationDistance) -> String { m >= 1000 ? String(format: "%.1f km", m / 1000) : "\(Int((m / 10).rounded()) * 10) m" }
private func duration(_ t: TimeInterval) -> String { let m = Int((t / 60).rounded()); return m >= 60 ? "\(m / 60) h \(m % 60) min" : "\(m) min" }

/// Step-by-step: the next turn, how far to it, and End.
private struct NavBanner: View {
    @ObservedObject var nav: Navigator
    @ObservedObject var sharer: LiveSharer
    let onShare: () -> Void
    let onEnd: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: nav.symbol).font(.largeTitle.bold())
            VStack(alignment: .leading, spacing: 2) {
                Text(nav.arrived ? "You've arrived" : nav.instruction).font(.headline).lineLimit(2)
                if !nav.arrived { Text("in \(distance(nav.metres))").font(.title3.bold()).opacity(0.9) }
            }
            Spacer(minLength: 0)
            VStack(spacing: 6) {
                Button("End", action: onEnd).buttonStyle(.bordered).tint(.white)
                if !sharer.on { Button(action: onShare) { Image(systemName: "person.wave.2") }.buttonStyle(.bordered).tint(.white).accessibilityLabel("Share arrival time") }
            }
        }
        .padding(14).foregroundStyle(.white).background(.teal, in: RoundedRectangle(cornerRadius: 14))
    }
}

/// A place's card: what it is, how far, Look Around, photos and reviews, call / website /
/// share, nearby public transport, save and directions.
private struct PlaceSheet: View {
    let place: Place
    @ObservedObject var model: MapsModel
    let here: CLLocation?
    let parked: Bool
    let onDirections: () -> Void
    let onAddStop: () -> Void
    let onClearParked: () -> Void
    @Environment(\.openURL) private var openURL
    @State private var eta: TimeInterval?
    @State private var scene: MKLookAroundScene?
    @State private var details: PlaceDetails?
    @State private var photos: [UIImage] = []
    @State private var loadingDetails = false
    @State private var stops: [PtvStop]?
    @State private var deps: [Int: [PtvDeparture]] = [:]
    @State private var air: AirNow?
    @State private var naming: String?
    @State private var saveList: String?
    @State private var name = ""

    var body: some View {
        List {
            header
            actions
            if let scene { Section { LookAroundPreview(initialScene: scene).frame(height: 130).listRowInsets(EdgeInsets()) } }
            if !photos.isEmpty { photoStrip }
            if let details { googleInfo(details) }
            else if !parked { Section { Button { Task { await loadDetails() } } label: { HStack { Label("Photos, reviews and hours", systemImage: "photo.on.rectangle"); if loadingDetails { Spacer(); ProgressView() } } } } }
            transitSection
            Section { DisclosureGroup("More") {
                LabeledContent("Coordinates") {
                    Button(coordText) { UIPasteboard.general.string = coordText }.font(.footnote.monospacedDigit())
                }
                if let air, let label = air.label { LabeledContent("Air quality", value: "\(label)" + (air.aqi.map { " (\(Int($0)))" } ?? "")) }
                if let uv = air?.uv { LabeledContent("UV index", value: String(format: "%.0f", uv)) }
                Button { MKMapItem(placemark: MKPlacemark(coordinate: place.coordinate)).with(name: place.name).openInMaps() } label: { Label("Open in Apple Maps", systemImage: "map") }
                Button { if let u = URL(string: "https://www.google.com/maps/search/?api=1&query=\(place.coordinate.latitude),\(place.coordinate.longitude)") { openURL(u) } } label: { Label("Open in Google Maps", systemImage: "globe") }
            } }
            if parked { Section { Button("Clear parked car", role: .destructive, action: onClearParked) } }
        }
        .task { await loadBasics() }
        .alert(saveList == nil ? "Rename" : "Save as", isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil; saveList = nil } })) {
            TextField("Name", text: $name)
            Button("Cancel", role: .cancel) { naming = nil; saveList = nil }
            Button(saveList == nil ? "Rename" : "Save") {
                let n = name
                if let list = saveList { Task { await model.save(place, list: list, name: n) } } else { Task { await model.rename(place, to: n) } }
                naming = nil; saveList = nil
            }
        }
    }

    private var coordText: String { String(format: "%.6f, %.6f", place.coordinate.latitude, place.coordinate.longitude) }

    private var header: some View {
        Section {
            VStack(alignment: .leading, spacing: 3) {
                Text(place.name).font(.title3.bold()).lineLimit(2)
                if !place.address.isEmpty { Text(place.address).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
                HStack(spacing: 8) {
                    if let r = place.rating ?? details?.rating { Label(String(format: "%.1f", r), systemImage: "star.fill").foregroundStyle(.orange) }
                    if let price = place.price ?? details?.price { Text(price).foregroundStyle(.secondary) }
                    if let open = place.openNow ?? details?.openNow { Text(open ? "Open now" : "Closed").foregroundStyle(open ? .green : .red) }
                }
                .font(.subheadline)
                if let here {
                    let metres = here.distance(from: CLLocation(latitude: place.coordinate.latitude, longitude: place.coordinate.longitude))
                    Text("\(distance(metres)) away" + (eta.map { " · \(duration($0)) by car" } ?? "")).font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }

    /// One row of buttons, icon over label (like Apple Maps), so nothing needs scrolling to reach.
    private var actions: some View {
        Section {
            HStack(spacing: 6) {
                Button(action: onDirections) { tile(parked ? "Walk" : "Directions", "arrow.triangle.turn.up.right.diamond.fill", prominent: true) }
                if model.trip != nil && !parked { Button(action: onAddStop) { tile("Add stop", "plus") } }
                if let phone = place.phone ?? details?.phone, let u = URL(string: "tel:" + phone.filter { $0.isNumber || $0 == "+" }) {
                    Button { openURL(u) } label: { tile("Call", "phone.fill") }
                }
                if let site = place.website ?? details?.website.flatMap({ URL(string: $0) }) {
                    Button { openURL(site) } label: { tile("Website", "safari") }
                }
                if !parked {
                    Menu {
                        Button("Favourites") { ask("Favourites") }
                        ForEach(Place.labels, id: \.list) { l in Button("Set as \(l.name)") { Task { await model.save(place, list: l.list) } } }
                        if place.savedId != nil || place.isPin { Button("Rename") { name = place.name; saveList = nil; naming = place.name } }
                    } label: { tile("Save", "heart") }
                }
                if let share = URL(string: "https://maps.apple.com/?ll=\(place.coordinate.latitude),\(place.coordinate.longitude)&q=\(place.name.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "Place")") {
                    ShareLink(item: share, subject: Text(place.name)) { tile("Share", "square.and.arrow.up") }
                }
            }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 6, leading: 10, bottom: 6, trailing: 10))
        }
    }

    private func tile(_ title: String, _ icon: String, prominent: Bool = false) -> some View {
        VStack(spacing: 3) {
            Image(systemName: icon).font(.system(size: 17, weight: .semibold))
            Text(title).font(.caption2.weight(.medium)).lineLimit(1).minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, minHeight: 50)
        .foregroundStyle(prominent ? Color.white : Color.teal)
        .background(prominent ? Color.teal : Color.teal.opacity(0.13), in: RoundedRectangle(cornerRadius: 10))
        .contentShape(RoundedRectangle(cornerRadius: 10))
    }

    private func ask(_ list: String) { name = place.name; saveList = list; naming = place.name }

    private var photoStrip: some View {
        Section {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Array(photos.enumerated()), id: \.offset) { _, img in
                        Image(uiImage: img).resizable().scaledToFill().frame(width: 150, height: 110).clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                }
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
        }
    }

    @ViewBuilder private func googleInfo(_ d: PlaceDetails) -> some View {
        Section("About") {
            if let s = d.summary { Text(s) }
            if let r = d.rating { Text("\(String(format: "%.1f", r))★ from \(d.ratings ?? 0) reviews").foregroundStyle(.secondary) }
            if let o = d.offers, !o.isEmpty { Text(o.joined(separator: " · ")).font(.subheadline) }
            if let h = d.hours, !h.isEmpty {
                DisclosureGroup("Opening hours") { ForEach(h, id: \.self) { Text($0).font(.footnote) } }
            }
            if let g = d.google, let u = URL(string: g) { Button { openURL(u) } label: { Label("Menu, bookings and more on Google", systemImage: "fork.knife") } }
        }
        if let reviews = d.reviews, !reviews.isEmpty {
            Section { DisclosureGroup("Reviews (\(reviews.count))") {
                ForEach(reviews, id: \.self) { r in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(r.by ?? "Someone").font(.subheadline.bold())
                            if let s = r.rating { Text(String(repeating: "★", count: Int(s))).foregroundStyle(.orange).font(.caption) }
                            Spacer()
                            if let w = r.when { Text(w).font(.caption).foregroundStyle(.secondary) }
                        }
                        Text(r.text).font(.footnote).lineLimit(6)
                    }
                }
            } }
        }
    }

    @ViewBuilder private var transitSection: some View {
        Section("Public transport nearby") {
            if let stops {
                if stops.isEmpty { Text("No stops close by.").foregroundStyle(.secondary) }
                ForEach(stops.prefix(5)) { s in
                    DisclosureGroup {
                        if let list = deps[s.id] {
                            if list.isEmpty { Text("No departures soon.").foregroundStyle(.secondary) }
                            ForEach(Array(list.prefix(5).enumerated()), id: \.offset) { _, d in
                                HStack {
                                    Text(d.minutes.map { $0 <= 0 ? "Now" : "\($0) min" } ?? "").font(.subheadline.monospacedDigit().bold()).frame(width: 60, alignment: .leading)
                                    Text([d.line, d.towards.map { "to \($0)" }].compactMap { $0 }.joined(separator: " ")).font(.subheadline).lineLimit(1)
                                    Spacer()
                                    if let p = d.platform { Text("Plat. \(p)").font(.caption).foregroundStyle(.secondary) }
                                    if d.live { Image(systemName: "dot.radiowaves.left.and.right").font(.caption).foregroundStyle(.green) }
                                }
                            }
                        } else { ProgressView() }
                        Button { SharedBox.update { $0.stop = SharedStop(id: s.id, type: s.type, name: s.name) }; WidgetCenter.shared.reloadAllTimelines(); model.problem = "\(s.name) is now on the Next departure widget." } label: {
                            Label("Show on the Next departure widget", systemImage: "rectangle.stack.badge.plus")
                        }
                    } label: {
                        VStack(alignment: .leading) {
                            Text(s.name).font(.subheadline.weight(.semibold))
                            Text("\(s.kind) · \(distance(Double(s.meters ?? 0)))").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .task { if deps[s.id] == nil, let api = model.api { deps[s.id] = (try? await api.departures(s)) ?? [] } }
                }
            } else {
                Button { Task { stops = (try? await model.api?.stopsNear(place.coordinate)) ?? [] } } label: { Label("Show stops and departures", systemImage: "tram") }
            }
        }
    }

    /// Free things straight away: drive time, Look Around, air quality.
    private func loadBasics() async {
        if let here {
            let req = MKDirections.Request()
            req.source = MKMapItem(placemark: MKPlacemark(coordinate: here.coordinate))
            req.destination = MKMapItem(placemark: MKPlacemark(coordinate: place.coordinate))
            req.transportType = .automobile
            eta = try? await MKDirections(request: req).calculateETA().expectedTravelTime
        }
        scene = try? await MKLookAroundSceneRequest(coordinate: place.coordinate).scene
        air = try? await model.api?.air(place.coordinate)
    }

    /// Google's photos, reviews and hours: only when asked (there's a daily allowance).
    private func loadDetails() async {
        guard let api = model.api, !loadingDetails else { return }
        loadingDetails = true
        defer { loadingDetails = false }
        do {
            guard let d = try await api.googleDetails(name: place.name, at: place.coordinate) else { model.problem = "Google doesn't know this place."; return }
            details = d
            for ph in (d.photos ?? []).prefix(4) {
                if let data = try? await api.photo(ph.name), let img = UIImage(data: data) { photos.append(img) }
            }
        } catch { model.problem = "Couldn't load details: \(error.localizedDescription)" }
    }
}

/// A panel on the map for a place card or directions. Unlike a sheet it leaves the tab bar visible.
/// Drag or tap the handle to make it taller or shorter; drag it down (or tap X) to close.
private struct MapPanel<Content: View>: View {
    @Binding var big: Bool
    let onClose: () -> Void
    @ViewBuilder let content: Content
    @GestureState private var drag: CGFloat = 0

    var body: some View {
        GeometryReader { g in
            let h = g.size.height * (big ? 0.85 : 0.44)
            VStack(spacing: 0) {
                ZStack {
                    Capsule().fill(Color.secondary.opacity(0.45)).frame(width: 38, height: 5)
                    HStack {
                        Spacer()
                        Button(action: onClose) {
                            Image(systemName: "xmark.circle.fill").font(.title2).symbolRenderingMode(.hierarchical).foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Close")
                    }
                }
                .padding(.horizontal, 12)
                .frame(height: 34)
                .contentShape(Rectangle())
                .onTapGesture { withAnimation(.snappy) { big.toggle() } }
                .gesture(DragGesture(minimumDistance: 8)
                    .updating($drag) { v, s, _ in s = v.translation.height }
                    .onEnded { v in
                        withAnimation(.snappy) {
                            if v.translation.height < -40 { big = true }
                            else if v.translation.height > 40 { if big { big = false } else { onClose() } }
                        }
                    })
                content
                    .scrollContentBackground(.hidden)
                    .listSectionSpacing(.compact)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(height: min(g.size.height, max(140, h - drag)))
            .background(.regularMaterial, in: UnevenRoundedRectangle(topLeadingRadius: 18, topTrailingRadius: 18))
            .shadow(color: .black.opacity(0.18), radius: 8, y: -2)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        }
    }
}

private extension MKMapItem {
    func with(name: String) -> MKMapItem { self.name = name; return self }
}

/// Directions: the stops, how (car / public transport / walk), options, when, routes and Start.
private struct TripSheet: View {
    @ObservedObject var model: MapsModel
    let here: CLLocation?
    let onStart: () -> Void
    @State private var whenKind = "now"
    @State private var when = Date()

    private var trip: Binding<Trip> {
        Binding(get: { model.trip ?? Trip(stops: []) }, set: { model.trip = $0 })
    }

    var body: some View {
        List {
            Section {
                Picker("How", selection: trip.mode) {
                    Text("Car").tag("drive"); Text("Public transport").tag("transit"); Text("Walk").tag("walk")
                }
                .pickerStyle(.segmented)
                ForEach(Array((model.trip?.stops ?? []).enumerated()), id: \.element.id) { i, s in
                    HStack {
                        Image(systemName: i == (model.trip?.stops.count ?? 1) - 1 ? "mappin.circle.fill" : "\(i + 1).circle").foregroundStyle(.teal)
                        Text(s.name).lineLimit(1)
                        Spacer()
                        if i > 0 { Button { model.moveStops(IndexSet(integer: i), i - 1) } label: { Image(systemName: "arrow.up") }.buttonStyle(.borderless) }
                        if (model.trip?.stops.count ?? 0) > 1 { Button { model.removeStop(s) } label: { Image(systemName: "xmark") }.buttonStyle(.borderless) }
                    }
                }
                if model.trip?.mode != "transit" {
                    Text("To add a stop, find a place and tap Add stop on its card.").font(.caption).foregroundStyle(.secondary)
                }
            }
            options
            results
            if !model.legs.isEmpty || !model.transit.isEmpty {
                Section("Along the way") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            ForEach(Chip.along, id: \.self) { c in
                                Button { Task { await model.searchAlong(c) } } label: { Label(c.title, systemImage: c.icon).font(.subheadline) }
                                    .buttonStyle(.bordered).tint(model.alongChip == c.title ? .teal : .gray)
                            }
                        }
                    }
                    if model.alongBusy { HStack { ProgressView(); Text("Looking along the route…").foregroundStyle(.secondary) } }
                    ForEach(model.alongList) { p in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(p.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                let sub = [p.rating.map { String(format: "%.1f★", $0) }, p.openNow.map { $0 ? "Open" : "Closed" }, p.address.isEmpty ? nil : p.address].compactMap { $0 }.joined(separator: " · ")
                                if !sub.isEmpty { Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                            }
                            Spacer()
                            Button { model.addStop(p) } label: { Label("Add", systemImage: "plus") }.buttonStyle(.borderedProminent).tint(.teal)
                        }
                    }
                }
            }
        }
        .onChange(of: model.trip?.mode) { _, _ in Task { await model.route(from: here) } }
        .onChange(of: whenKind) { _, k in setWhen(k) }
        .onChange(of: when) { _, _ in if whenKind != "now" { setWhen(whenKind) } }
    }

    private func setWhen(_ k: String) {
        guard var t = model.trip else { return }
        t.when = k == "now" ? nil : when
        t.arrive = k == "arrive"
        model.trip = t
        Task { await model.route(from: here) }
    }

    @ViewBuilder private var options: some View {
        Section("Options") {
            Picker("When", selection: $whenKind) { Text("Leave now").tag("now"); Text("Leave at").tag("leave"); Text("Arrive by").tag("arrive") }
            if whenKind != "now" { DatePicker(whenKind == "arrive" ? "Arrive by" : "Leave at", selection: $when, in: Date()...) }
            if model.trip?.mode == "drive" {
                Toggle("Avoid tolls", isOn: Binding(get: { model.trip?.avoidTolls ?? false }, set: { v in model.trip?.avoidTolls = v; Task { await model.route(from: here) } }))
                Toggle("Avoid motorways", isOn: Binding(get: { model.trip?.avoidHighways ?? false }, set: { v in model.trip?.avoidHighways = v; Task { await model.route(from: here) } }))
            }
            if model.trip?.mode == "transit" {
                Picker("Prefer", selection: Binding(get: { model.trip?.prefer ?? "" }, set: { v in model.trip?.prefer = v; Task { await model.route(from: here) } })) {
                    Text("Best route").tag(""); Text("Less walking").tag("less_walking"); Text("Fewer changes").tag("fewer_transfers")
                }
                HStack {
                    Text("Only")
                    Spacer()
                    ForEach(["train", "tram", "bus"], id: \.self) { m in
                        let on = model.trip?.only.contains(m) ?? false
                        Button(m.capitalized) {
                            if on { model.trip?.only.remove(m) } else { model.trip?.only.insert(m) }
                            Task { await model.route(from: here) }
                        }
                        .buttonStyle(.bordered).tint(on ? .teal : .gray)
                    }
                }
                Button { Task { await model.findParkRide() } } label: { Label("Drive to a station, then the train", systemImage: "car.side.arrowtriangle.right") }
            }
        }
    }

    @ViewBuilder private var results: some View {
        if model.routing { Section { HStack { ProgressView(); Text("Finding routes…").foregroundStyle(.secondary) } } }
        if !model.legs.isEmpty {
            Section {
                HStack {
                    VStack(alignment: .leading) {
                        Text(duration(model.totalTime)).font(.title2.bold())
                        Text("\(distance(model.totalDistance))" + (model.legs.count > 1 ? " · \(model.legs.count) legs" : "")).foregroundStyle(.secondary)
                        if let name = model.legs.first?.name, model.legs.count == 1, !name.isEmpty { Text("via \(name)").font(.caption).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    Button("Start", action: onStart).buttonStyle(.borderedProminent).tint(.green)
                }
                ForEach(model.alternatives, id: \.self) { r in
                    Button { model.useAlternative(r) } label: {
                        HStack {
                            Text(duration(r.expectedTravelTime)).bold()
                            Text("\(distance(r.distance))" + (r.name.isEmpty ? "" : " · via \(r.name)")).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }
                DisclosureGroup("Steps") {
                    ForEach(model.legs.flatMap { $0.steps }.filter { !$0.instructions.isEmpty }, id: \.self) { s in
                        HStack(alignment: .top) {
                            Image(systemName: Navigator.symbol(for: s.instructions)).frame(width: 22)
                            VStack(alignment: .leading) { Text(s.instructions); Text(distance(s.distance)).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                }
            }
        }
        if !model.transit.isEmpty {
            Section("Public transport") {
                ForEach(model.transit) { r in
                    Button { model.transitLine = r.polyline.map(Polyline.decode) ?? [] } label: { TransitRow(route: r) }.buttonStyle(.plain)
                }
            }
        }
        if !model.parkRide.isEmpty {
            Section("Drive to a station") {
                ForEach(model.parkRide) { o in
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(o.minutes) min via \(o.station.name)").font(.headline)
                        Text("Drive \(o.drive.minutes) min, then").font(.caption).foregroundStyle(.secondary)
                        TransitRow(route: o.ride)
                    }
                }
            }
        }
    }
}

/// "2026-12-19T08:05:00.000Z" -> "7:05 pm" (local time).
private func clock(_ iso: String?) -> String? {
    guard let iso else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    guard let d = f.date(from: iso) ?? plain.date(from: iso) else { return nil }
    return d.formatted(date: .omitted, time: .shortened)
}

private struct TransitRow: View {
    let route: TransitRoute
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("\(route.minutes) min").font(.headline)
                if let l = clock(route.leaves), let a = clock(route.arrives) { Text("\(l) – \(a)").font(.subheadline).foregroundStyle(.secondary) }
            }
            HStack(spacing: 4) {
                ForEach(Array(route.steps.enumerated()), id: \.offset) { _, s in
                    if s.mode == "transit" {
                        Text(s.line ?? "").font(.caption.bold()).padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Color(hex: s.color) ?? .gray, in: RoundedRectangle(cornerRadius: 4))
                            .foregroundStyle(Color(hex: s.textColor) ?? .white)
                    } else {
                        Label("\(s.minutes ?? 0)", systemImage: s.mode == "walk" ? "figure.walk" : "car").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            ForEach(route.steps.filter { $0.mode == "transit" }, id: \.self) { s in
                Text("\(s.fromText ?? "") \(s.from ?? "") → \(s.to ?? "")").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

/// Where the phone is (when in use only).
@MainActor
final class Here: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published var location: CLLocation?
    private let manager = CLLocationManager()

    func start() {
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.requestWhenInUseAuthorization()
        manager.startUpdatingLocation()
    }
    /// Called with every new position, also with the screen off while navigating or sharing.
    var onUpdate: (@MainActor (CLLocation) -> Void)?

    func precise(_ on: Bool) {
        manager.desiredAccuracy = on ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyHundredMeters
        manager.distanceFilter = on ? 5 : 50
    }
    /// Keeps getting positions with the screen off (navigating, or sharing your location). Only
    /// then: the blue pill shows while it's on.
    func background(_ on: Bool) {
        manager.allowsBackgroundLocationUpdates = on
        manager.showsBackgroundLocationIndicator = on
        manager.pausesLocationUpdatesAutomatically = !on
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let last = locations.last else { return }
        Task { @MainActor in
            self.location = last
            self.onUpdate?(last)
        }
    }
}

/// Google's encoded polyline.
enum Polyline {
    /// Coordinates -> Google's encoded polyline (5 decimal places).
    static func encode(_ pts: [CLLocationCoordinate2D]) -> String {
        var out = ""
        var lastLat = 0, lastLng = 0
        func put(_ v: Int) {
            var x = v < 0 ? ~(v << 1) : (v << 1)
            while x >= 0x20 {
                out.unicodeScalars.append(UnicodeScalar(UInt8((0x20 | (x & 0x1f)) + 63)))
                x >>= 5
            }
            out.unicodeScalars.append(UnicodeScalar(UInt8(x + 63)))
        }
        for p in pts {
            let lat = Int((p.latitude * 1e5).rounded()), lng = Int((p.longitude * 1e5).rounded())
            put(lat - lastLat); put(lng - lastLng)
            lastLat = lat; lastLng = lng
        }
        return out
    }
    static func decode(_ s: String) -> [CLLocationCoordinate2D] {
        var out: [CLLocationCoordinate2D] = []
        let bytes = Array(s.utf8)
        var i = 0, lat = 0, lng = 0
        while i < bytes.count {
            var values = [0, 0]
            for k in 0..<2 {
                var shift = 0, result = 0, b = 0
                repeat { b = Int(bytes[i]) - 63; i += 1; result |= (b & 0x1f) << shift; shift += 5 } while b >= 0x20 && i < bytes.count
                values[k] = (result & 1) != 0 ? ~(result >> 1) : (result >> 1)
            }
            lat += values[0]; lng += values[1]
            out.append(CLLocationCoordinate2D(latitude: Double(lat) / 1e5, longitude: Double(lng) / 1e5))
        }
        return out
    }
}

extension Color {
    /// "#094c8d" -> Color
    init?(hex: String?) {
        guard var h = hex?.trimmingCharacters(in: .whitespaces), !h.isEmpty else { return nil }
        if h.hasPrefix("#") { h.removeFirst() }
        guard h.count == 6, let v = Int(h, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}


/// Apple's suggestions while typing (MKLocalSearchCompleter: on the phone, free, no Google).
@MainActor
final class Completer: NSObject, ObservableObject, MKLocalSearchCompleterDelegate {
    @Published var items: [MKLocalSearchCompletion] = []
    private let completer = MKLocalSearchCompleter()

    override init() {
        super.init()
        completer.delegate = self
        completer.resultTypes = [.pointOfInterest, .address]
    }

    func update(_ text: String, near: CLLocation?) {
        let q = text.trimmingCharacters(in: .whitespaces)
        guard q.count >= 2 else { clear(); return }
        if let near { completer.region = MKCoordinateRegion(center: near.coordinate, latitudinalMeters: 30000, longitudinalMeters: 30000) }
        completer.queryFragment = q
    }

    func clear() { completer.cancel(); items = [] }

    nonisolated func completerDidUpdateResults(_ c: MKLocalSearchCompleter) {
        let found = c.results
        Task { @MainActor in self.items = found }
    }
    nonisolated func completer(_ c: MKLocalSearchCompleter, didFailWithError error: Error) {
        Task { @MainActor in self.items = [] }
    }
}
