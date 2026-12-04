# Portland Transit Arrivals for Gladys Assistant

An unofficial [Gladys Assistant](https://gladysassistant.com) integration: the
next arrivals at up to six stops of the Portland, Oregon area and the service
alerts in effect there, read from the public web services of TriMet\*
(developer.trimet.org: Arrivals V2 and Alerts V2) with your own free AppID.

It is not affiliated with, sponsored by nor endorsed by TriMet\*, and it is not
an official source; the data is provided as is. It was **never tested with a
real AppID** nor on a real Gladys installation: the web services are simulated
in the tests from their official documentation; only the answer without a
valid AppID was seen live (2026-12-04).

\* TriMet and TransitTracker are registered trademarks of TriMet. All rights reserved.

- User documentation: [English](docs/en.md), [français](docs/fr.md).
- AppID: free, from the [developer site](https://developer.trimet.org/appid/registration/).
  It has a daily quota (1,000,000 requests by default); the integration counts
  its requests per Portland day, keeps the count in `/data`, and stays within
  its own daily budget (10,000 by default).
- Terms: [terms of use of developer.trimet.org](https://developer.trimet.org/terms_of_use.shtml)
  and the Web Services API terms (limited, revocable license; no TriMet\* logo;
  the TriMet\* mark used only to identify the data, with its notice). See
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Development

```bash
npm install
npm test
npm run lint
npm run format:check
node scripts/mutants.mjs      # mutation check of the guards (slow; use memcap)
node scripts/cover.mjs        # regenerates cover.png
```

The rules of the project are in [CLAUDE.md](CLAUDE.md), the decisions in
[TODO.md](TODO.md).

## License

Apache-2.0 for the code of this repository. The data of the web services is
not covered by it (see the notices).
