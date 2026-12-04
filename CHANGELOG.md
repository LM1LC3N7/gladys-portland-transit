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
