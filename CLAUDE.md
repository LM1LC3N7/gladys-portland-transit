# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for human
contributors.

## What this is

A Gladys Assistant **external integration**: a Node.js service (Node 22+, ESM,
no build step) that runs in its own sandboxed Docker container and talks to
Gladys through
[`@gladysassistant/integration-sdk`](https://github.com/GladysAssistant/integration-sdk-js),
its only runtime dependency. It started from the official JavaScript template.

## Commands

```bash
npm install
npm test                                  # node --test --test-timeout=60000
node --test test/app.test.js              # one file
node --test --test-name-pattern "429"     # tests whose name matches
npm run lint                              # ESLint
npm run format:check                      # Prettier, as the CI runs it
npm run format                            # Prettier, fix in place
npx github:GladysAssistant/integration-store .   # store admission checks
```

The CI (`.github/workflows/ci.yml`) runs `format:check`, `lint` and `test` on
Node 22 and 24, and builds the Docker image: run the three commands before
pushing.

## Architecture

```
index.js                          SDK wiring only: handlers registered before connect()
src/app.js                        TransitApp: rounds, pace (1 s gap), daily budget, pauses, refused AppID, status, trigger
src/trimet.js                     one bounded GET, strict reading of Arrivals V2 and Alerts V2
src/time.js                       epoch ms read strictly, the Portland day of the budget
src/watch.js                      what a stop sees: its departures, minutes, texts
src/config.js                     strict reading of the configuration (manifest `config_schema`), AppID never echoed
src/devices.js                    one read-only device per watched stop (id = kind, slot and stop id)
src/i18n.js                       every text, English and French
src/store.js                      /data state (last attempt, count of the day, pauses, refused AppID prints, alerts seen)
gladys-assistant-integration.json manifest: name, config_schema, actions, scene trigger, image...
docs/en.md, docs/fr.md            user documentation, re-hosted by Gladys (mandatory)
test/                             node --test, fake Gladys of the SDK, virtual clock (test/kit)
scripts/cover.mjs                 generates cover.png (800x534), plain Node
scripts/mutants.mjs, mutants.json mutation check of the guards (one at a time, memcap)
.github/scripts/release.mjs       release helpers (manifest bump, changelog), tested in test/
```

Rules of the web services kept by the code: the AppID travels in the query string (the service requires it), so a
URL is never logged nor shown, and an error says its kind only; each request is counted (per Portland day) and the
count saved to /data before it leaves; the daily budget is never exceeded and the interval stretches to fit 90 % of
it, alerts included; a refused AppID is only an HTTP 401/403 of the ARRIVALS whose body says "A valid appID is
required" (never an `errorMessage` of a 200 answer): any other 401/403, and any of the alerts, is an unexpected answer
(pause); a refused AppID is never sent again until it changes or the button's retry succeeds (in the process the
refused AppID itself, in memory; after a restart two salted 8-bit prints must both match); the pauses of the AppID
(429, 401/403 without the text, an error inside a 200) end with it (in memory and, by two salted 8-bit prints kept with the pause, after a
restart), the 5xx and `Retry-After` pauses stay; the count of the day carries no print of the AppID; never sooner than the
interval (restart, reconnection, unchanged configuration, Discovery; the button only retries a refused AppID);
nothing published for a failed, stale (`queryTime` far from `Date`, or not newer than the previous one) or
unreadable answer, nor "no departure" when the service says the arrivals are not reported (an empty list, a route not seen, an entry
without id included). Terms of use: no TriMet\*
mark in the name, no TriMet\* logo, "TriMet*" only to identify the data with the notice, "unofficial" said.

## Rules

- **External ids are forever.** Build them with
  `gladys.externalIds(type, platformId)`, `platformId` being the unique id the
  platform gives the device (serial, cloud id, MAC), never a label. Gladys keys
  devices, their history, scenes and dashboards on them: changing one creates a
  new device and orphans the old one. The same goes for every key users store:
  manifest `config_schema`, `actions`, widget and scene keys, feature keys.
- **The container rootfs is read-only.** Write only under `/data`, the one
  writable volume. Never log tokens, passwords or API keys.
- **Versions belong to the Release workflow** (Actions → Release). Never edit
  `version` in `package.json` or in the manifest, nor the `docker_image` tag,
  by hand (0.1.0 was set by hand once, see TODO.md). `test/manifest.test.js`
  checks they agree.
- **Changelog.** Every user-visible change adds a line under `## [Unreleased]`
  in `CHANGELOG.md` (`### Added`, `Changed`, `Fixed`, `Removed`, `Security`).
  Never write a version heading: the Release workflow moves the section, and it
  becomes the notes of the GitHub Release.
- **Manifest.** Texts are multi-language objects `{ "en": ..., "fr": ... }`:
  `label`, `description` and `placeholder` alike, never a plain string. The
  catalog `description` holds 10 to 100 characters per language. A field the
  older cores do not know needs a higher `gladys_version` minimum
  (`categories`: 4.86.0; `widgets`, `scene_triggers`, `scene_actions`,
  `type: "provider"`: 5.1.0). `test/manifest.test.js` ties the manifest to the
  code (defaults, action, scene and widget handlers): change both sides
  together.
- **User-facing text** is bilingual (English and French): action messages,
  manifest texts, and `docs/en.md` / `docs/fr.md`, kept in sync.
- **Style.** Prettier formats, ESLint catches mistakes. Comments explain why,
  in English. Tests never touch the network.
