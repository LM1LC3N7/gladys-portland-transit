# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

### Added

- The next arrivals at up to six stops of the Portland, Oregon area (Arrivals
  web service V2) and the alerts in effect there (Alerts web service V2), with
  your own free AppID: one device each, with the next and following departure,
  the departures within 30 minutes, a summary, the alerts count and the first
  alert.
- A daily budget of requests (10,000 by default) counted per Portland day and
  kept in `/data`; the read interval stretched to fit it.
- The scene trigger "New transit alert at a stop".
- The button "Show the last read / retry the AppID".

### Fixed

- "No predicted departure" and the counter 0 are never published when the
  service says the arrivals are not reported: an empty list, a route not seen
  in the arrivals or an entry without readable id now count.
- Another AppID lifts the pauses the old one earned (a 429, a 401 or 403 without
  the text of the service), also after a restart; server-error pauses stay.
- An error message naming the AppID inside a normal answer no longer refuses
  the AppID for good.
- `/data` keeps no print of the working AppID: the count of requests of the
  day goes on when the AppID changes.
- The status stays readable with six failing stops (a summary, the warnings
  kept).
- An alert that begins later is announced when it begins.
- A departure without sign says "Ligne 20" in French.
- `TriMet*` carries its asterisk at every mention in the texts (the third-party
  notices too).
- An error message inside a normal answer (an unknown AppID, say) now pauses
  the web service (1 minute, doubled) instead of asking again every interval;
  it is still never a refusal.
- The print kept with a pause is two salted 8-bit prints, both to match after a
  restart, and it follows the salt of `/data` when memory and file are merged.
- The real-clock test no longer fails at random (half the gap, not 0.9).
