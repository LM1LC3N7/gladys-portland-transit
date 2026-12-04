# Third-party notices

## Data of the TriMet* web services

TriMet and TransitTracker are registered trademarks of TriMet. All rights reserved.

The integration reads, at run time, two public web services of
https://developer.trimet.org: Arrivals V2 (`/ws/v2/arrivals`) and Alerts V2
(`/ws/v2/alerts`). Their use needs an AppID that each user registers for and
is governed by the Web Services API terms accepted at registration and the
terms of use of the developer site (https://developer.trimet.org/terms_of_use.shtml,
read on 2026-12-04): a limited, revocable license to use, reproduce,
redistribute and display the data, provided "as is" without warranty; no use
of the TriMet* marks except to identify the data, marked with an asterisk and
the notice above; no impression of sponsorship by or affiliation with TriMet*.
The name of the integration ("Portland Transit Arrivals") holds no TriMet* mark,
the cover holds no TriMet* logo, and the docs say the integration is
unofficial. Each user reads the web services with their own AppID from their
own Gladys. The data is **not covered by the Apache License** of this
repository.

No code of TriMet* is used: the client is written from the web services
documentation (https://developer.trimet.org/ws_docs/, Arrivals V2 and Alerts
V2 pages) and from the answer without a valid AppID seen live. The tests build
their answers from that documentation; no captured data is in the repository.

## gladys-testkit

`test/kit/clock.mjs` is copied from gladys-testkit (Apache-2.0, same author as this repository).

## npm dependencies

The only runtime dependency is `@gladysassistant/integration-sdk` (Apache-2.0); its license ships in
`node_modules/@gladysassistant/integration-sdk/LICENSE` of the image.
