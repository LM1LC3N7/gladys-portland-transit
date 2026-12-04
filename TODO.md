# TODO

## Before announcing

- [ ] Try it with a real AppID: the answers with an AppID were only simulated from the official documentation
      (Arrivals web service V2 and Alerts web service V2 pages of developer.trimet.org, read on 2026-12-04). Only
      the refusal without a valid AppID was seen live (HTTP 403, `text/html`, "A valid appID is required to access
      this resource.").
- [ ] Install it on a real Gladys 5.3+ and add two stops: device creation, texts, the scene trigger.
- [ ] Turn on "Private vulnerability reporting" (SECURITY.md points there).
- [ ] Store metadata kept out of the manifest (no `keywords`): Portland, Oregon, bus, light rail, streetcar,
      transit, arrivals.

## To confirm with a real AppID

- [ ] The JSON shape: `resultSet.queryTime`, `arrival[]`, `location[]`, the field `fullSign` (the docs spell
      `fullsign`: both read), the times as numbers of ms (strings of digits read too).
- [ ] The text of `errorMessage` for an unknown stop id (assumed to name the location: "stop_missing", asked again
      after 30 min); an answer that neither names the stop in `location` nor has an arrival there is read the same.
- [ ] Whether the Alerts V2 answer carries `queryTime` (not in the docs; absent, the HTTP `Date` dates it).
- [ ] What the service answers past the daily quota of the AppID (not documented: a 429 pauses, a 403 without the
      refusal text is an unexpected answer and pauses, never a refusal).

## Decisions

- **Version 0.1.0** set by hand in package.json, package-lock.json, the manifest and its `docker_image`
  (`ghcr.io/lm1lc3n7/gladys-portland-transit:0.1.0`); the User-Agent reads package.json.
- **SDK `^0.16.1`**, the latest published (npm registry, 2026-12-02): no change needed for a read-only device
  integration. `gladys_version >=5.3.0` for `countries: ["US"]`.
- **Name**: "Portland Transit Arrivals" (25 characters). The terms of use of developer.trimet.org forbid using the
  TriMet\* marks (TRIMET, MAX, TRANSIT TRACKER...) in connection with the products of others or in a way that implies
  affiliation; the Web Services API terms allow "TriMet\*" and "TransitTracker" only to identify the data, marked
  with an asterisk and the notice "* TriMet and TransitTracker are registered trademarks of TriMet. All rights
  reserved.". So: no mark in the name nor in the catalog description, "TriMet*" with the notice in the
  configuration intro, the docs and the notices only, "unofficial / not affiliated" said, no logo, a cover with
  neutral colors. "MAX" is avoided in our texts (the stop and sign texts of the service may carry it: data).
- **Requests**: one Arrivals V2 request per stop (`minutes=30`, `arrivals=2`): a stop id the service refuses never
  holds the others (the service takes up to 128 ids per request, but an error answer has no per-stop detail).
  Alerts V2 every 5 minutes per stop, `locIDs` and `routes` (inclusive: the alerts of the stop and of the routes
  seen there, or of the routes of the filter). The alerts need the AppID: counted in the budget too.
- **Quota**: 1,000,000 requests a day per AppID by default ("Why register?" page). Own daily budget, 10,000 by
  default (5,000 to 1,000,000; 5,000 holds six stops at 600 s with their alerts), counted per Portland date (the
  reset time of the provider is not documented), written to `/data` before each request; a later date in `/data`
  (clock gone back) keeps counting on it, a date after tomorrow is not believed. The interval is stretched so that
  the planned rounds and alerts use 90 % of the budget at most. The count does not depend on the
  AppID (no print of the good AppID in `/data`): another AppID goes on with it.
- **Read interval**: 60 s by default, 30 s at least (as gladys-chicago-transit); an answer whose `queryTime` is not
  newer than the previous one of that stop is a cached copy: nothing published.
- **Refused AppID**: only an HTTP 401/403 of the Arrivals whose body (4 KB read at most) says "valid appID is
  required". An `errorMessage` of a 200 answer is never a refusal. Any other 401/403, and any 401/403 or error of the Alerts
  (secondary), pauses that web service ("unexpected answer"), never a refusal. Kept as two salted 8-bit prints
  under two labels in `/data` (never the AppID; both must match after a restart: 1 in 65,536); in the process, the
  refused AppID itself is compared (memory only): a new AppID is always tried. A change of the AppID also lifts
  the pauses the old one earned (429, 401/403 without the text; after a restart, by two salted 8-bit prints kept
  with the pause); the 5xx and `Retry-After` pauses are the service's and stay. Lifted by a success of the button's retry (one request, 30 s at least after the previous one).
- **Statuses of an arrival**: `estimated` (the estimate), `scheduled` (the schedule, said "scheduled time"),
  `delayed` ("status of service is uncertain": the estimate, else the schedule, said "service uncertain"),
  `canceled` and `dropOffOnly` left out. An unknown status, or a time present but not readable, refuses the whole
  answer (never published short). `reportingStatus` "notReported" (or a status not documented) for the stop or a
  route concerned: nothing published ("no departure" would be false); "canceled", "reportSchedule",
  "reportEstimatesOnly" are published as read.
- **Texts, not numbers** for the next and following departure (as gladys-chicago-transit): the vehicle's short
  sign ("20 To Gresham TC") is the label. Counter "departures within 30 minutes".
- **Scene trigger**: new alert id at a stop, beginning known and within 24 h; the first read only learns; 10
  events per read at most; ids kept 7 days (500 at most) in `/data`, written before the events leave. A filter on
  `no_service` (a route or location of the alert with `no_service_flag`).
- **Alerts**: an alert whose `end` has passed is left out; links kept only on trimet.org and its subdomains.
- **/data**: as gladys-chicago-transit (never overwritten when unreadable, read again every 10 s on its own timer,
  merged on the safe side; a slow save over 2 s is late, not failed). `createFileStore` takes injected file
  functions so that EACCES/EIO/EISDIR are tested without chmod (the chmod test is skipped as root).
- **No `poll_frequency`**: the app reads at its own pace, as gladys-chicago-transit.
- **Mutation** (milestone 1): 54 mutants of the guards in `scripts/mutants.json`, run one at a time with
  `scripts/mutants.mjs` (copy of the repository, node_modules copied, baseline first): all killed. Dropped as
  equivalent: "the pause is not checked again just before the request" (`call()`: a round, the button and an older
  round never overlap, `inRound`; the round's own guard sees the pause first; kept as a defense, with a test of the
  late 429 of an older round), "the next round is not armed again after a failed round" (`round()` arms the next
  one before anything that can throw). "An AppID change lifts the refusal" is equivalent
  for the refusal only (the in-memory comparison already lets any other AppID through); for the pauses it is not
  (review r1): it has its own mutants.

## Next patch

- Review r4 minors (`_lots/lot28/reviews/portland-transit-r4.md`): m1, the per-stop backoff is kept in memory only (after a restart the stop is read once and the backoff restarts at 2 min): persist it or document it; m2, `adopt()` (`src/app.js:609-617`) does not apply a pause found in /data when /data, unreadable at start, becomes readable (429 pause of 5 h: 60 requests in 30 min, budget kept); m3, 4 mutants survive on the per-stop backoff (`app.js:1095, 349, 832, 1039`), first `isErroring` without the stop fingerprint check; m4, TODO.md lacks the per-stop backoff decision and still says 54 mutants (61).
