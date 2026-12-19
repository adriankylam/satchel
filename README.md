# Satchel

The household's planner at https://satchel.adrianlam.com: trips, maps, a flight log, loyalty
cards (iPhone app) and meals (recipes and meal plans). Shopping lists live on the server for
Dogear's Shopping tab; Satchel itself no longer shows them.

**Was Chow until 18 Dec 2026.** The name, icon, address and Worker name (`satchel`) changed. The repo, its database, R2 bucket, service bindings (`ChowHome`, `ChowSave`, `ChowShop`), the
`x-chow` header and the iPhone app's bundle id (`com.adrianlam.chow`) keep the old name so
nothing that talks to it breaks. chow.adrianlam.com still answers: page visits get a 301 to
satchel.adrianlam.com (`src/origin.js`), API calls (iPhone app, Home Assistant) work as before.

What it does:

- **Trips** (`#/trips`): a packing list made from a template and the trip's nights, people,
  activities and weather (Open-Meteo forecast, or last year's weather for later trips), ticked
  once to go and again to come home, with "still to buy" items sent to a shopping list; a
  day-by-day plan of flights, trains, stays, activities and notes with booking references and
  attached files; routes and times between stops (Google Routes, transit included) with live
  PTV departures for Victorian stations; weather, exchange rate and public holidays for the
  destination; read-only share links (`/share/trip/#token`) with a calendar feed.
- **Flights** (`#/flights`): a flight log with AirTrail's feature set. Map of routes (or the
  real flight tracks) on the same MapLibre + OpenFreeMap map as Maps, flat or globe; filters
  (upcoming / past, year, person, search); full details per flight (gate and runway times,
  scheduled and actual, terminals and gates, delays, passengers with seat, class and reason,
  booking reference, aircraft and registration, custom fields, a Planespotters photo and live
  airport weather). Flight number search (adsbdb, or AeroDataBox by date with the optional
  `AERODATABOX_KEY` secret). Tracks from GPX, KML, CSV or readsb traces (kept in R2), with
  takeoff and landing times read from them. Statistics, a visited-countries map (lived,
  visited, layover, wishlist; Natural Earth shapes, simplified to a third of the size, in `public/assets/countries.v2.json`),
  custom fields, public share pages (`/share/flights/#token`, only the details switched on),
  a calendar feed with reminders, duplicate finder, and import from AirTrail, Flightradar24,
  App in the Air, JetLog, TripIt, Flighty, byAir, JetLovers, OpenFlights, LogMyTrip and Miles &
  More (parsed in the browser, never added twice); export as AirTrail JSON, CSV or .ics.
  Airports come from `public/assets/airports.v1.json` (about 8,000 airports with IATA codes,
  from [mwgg/Airports](https://github.com/mwgg/Airports), MIT). Stored in D1 (migration 4:
  `flights`, `flight_fields`, `flight_shares`, `visited_countries`), per household.
  Flight bookings in a trip's plan (typed in or emailed in) and the flight log stay in step
  (`src/flightsync.js`, migration 6 `flights.stop`), and with `AERODATABOX_KEY` and the Howl
  binding each flight is checked 4 h, 90 min and 30 min before it leaves, with a Howl alert for
  a cancellation, a delay of 15 minutes or more, or a gate (`src/flightwatch.js`; no cron, the
  ChowClock alarm wakes for it).
- **Save for offline** on a trip keeps its attached files and the map around each booking on
  the device (`public/assets/tripoffline.js`); the plan and packing list are kept anyway.
- **Maps** (`#/maps`, web and iPhone): place search, saved lists, Home and Work, directions with
  live PTV departures, layers, places along the way, live location links (`/share/live/#token`).
  iPhone widgets: Travel time (Apple Maps, by car, public transport or walking; long-press >
  Edit Widget) and the navigation Live Activity. Train departures are Dogear's widget.
- **Meals** (`#/meals/...`): recipes, meal plans and cookbooks (was all of Chow).
- **Cards** (`#/cards`, **iPhone app only**): loyalty, membership and library cards with a big
  barcode for the checkout (Code 128, EAN-13 and QR drawn on the page, so it works offline),
  logos found from the shop's website, and **Add to Apple Wallet**. The cards are kept only in
  the iPhone's Keychain, synced by iCloud Keychain (`ios/Chow/CardStore.swift`): never in D1,
  never on the website. To make a Wallet pass the app sends the one card to
  `POST /api/v1/cards/pass`; the Worker signs it (src/wallet.js, WebCrypto, no packages) and
  keeps nothing (the PIN never goes in the pass). Set up once in Settings > Apple
  Wallet: Satchel makes the signing request, Apple returns the certificate.

## Outside services (all optional)

| Secret | Used for | Without it |
| --- | --- | --- |
| `GOOGLE_MAPS_KEY` | Place search, routes with times, the trip map (Places API (New), Routes API, Maps Static API), called only by the Worker | Destinations are found with Open-Meteo; no routes or map |
| `PTV_DEVID`, `PTV_KEY` | Live departures for Victorian train, tram and bus stops in a route | No live departures |
| `AERODATABOX_KEY` | Flight lookups by number and date, and the flight-day alerts | adsbdb lookups (route only), no alerts |

Weather (Open-Meteo), holidays (Nager.Date) and exchange rates (Frankfurter) need no key.
Kennel can pause maps calls with the `chow:maps` flag.

## Files and caching

The website's pages load their scripts and styles from `/v/<build>/` (this deploy's id, from
the `VERSION` binding), which the Worker serves from `public/assets/` with a one-year cache
(`src/build.js`). A deploy changes the folder, so phones and browsers download the app once
per deploy and otherwise open it from their cache. The files stay in `public/assets/` (the
iPhone app bundles them as they are). `npm run serve` with `VERSION=abc123` tries this locally.
