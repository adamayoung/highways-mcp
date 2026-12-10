# National Highways Developer Portal

Checked 2026-12-10. Base `https://api.data.nationalhighways.co.uk`.

## Common

- Headers: `Ocp-Apim-Subscription-Key: <key>`, `X-Response-MediaType: application/json`
  (default is XML). One subscription can cover all three APIs.
- Paging: first call without `pageCursor`; follow `x-next` until it's absent. `NhClient`
  accepts a full URL (same host, https only) or a bare cursor. Page size isn't documented: log
  `pages` per feed on day one (`nh feed loaded` lines, and `get_data_status`).
- Limit: 10 calls a minute per key; every page is a call. One queue, 6.5 s apart. 429 honours
  `Retry-After` (default 60 s); 401/403 backs off 30 minutes.
- Licence: OGL-style with NH amendments; must show "Powered by National Highways' Transport
  Data Feeds". No caching restriction, so polling and holding in memory is fine.
- Accounts are deactivated after 12 months unused.

## Feeds and schedule (`src/nh/store.ts`)

| Feed                 | Endpoint                                                     | Every  | Window                                    |
| -------------------- | ------------------------------------------------------------ | ------ | ----------------------------------------- |
| `closures_unplanned` | `/roads/v2.0/closures?closureType=unplanned`                 | 5 min  | now-6h to now+2h                          |
| `speed_unplanned`    | `/sma/v1.0/speedManagedAreas?speedRestrictionType=unplanned` | 5 min  | now-6h to now+2h                          |
| `signs`              | `/dvms/v1.0/vms?bBox=minLat,minLon,maxLat,maxLon`            | 3 min  | box around home, or national every 10 min |
| `closures_planned`   | `/roads/v2.0/closures?closureType=planned`                   | 30 min | now to now+14d                            |
| `speed_planned`      | `/sma/v1.0/speedManagedAreas?speedRestrictionType=planned`   | 60 min | now to now+14d                            |

`startDateTime`/`endDateTime` are sent as UTC ISO 8601 to the second (`2026-12-10T08:00:00Z`).
**Unverified**: the docs didn't show the exact format; check the first live call.

DVMS `bBox` is **lat,lon** order, the opposite of TomTom. It's `NH_DVMS_BBOX`, or ~120 km square
around `HOME_LOCATION` (looked up once at startup, never logged). With neither, no `bBox` is
sent and the whole network is pulled every 10 minutes: check `pages` for that feed on the first
live run, since every page counts against the 10-a-minute limit.

## DATEX II JSON

The JSON is a mechanical rendering of the XML schema, so `src/nh/datex.ts` reads it by field name
at any depth rather than by fixed path. Shapes we rely on (from the API docs):

- Closures/SMA: `D2Payload.situation[].situationRecord[]`, each record either wrapped
  (`{ sitRoadOrCarriagewayOrLaneManagement: {...} }`, `{ sitSpeedManagement: {...} }`) or bare.
  Fields: `idG`, `situationRecordVersionTime`, `probabilityOfOccurrence`,
  `validity.validityStatus` (planned, active, suspended),
  `validity.validityTimeSpecification.overallStartTime/overallEndTime`,
  `roadOrCarriagewayOrLaneManagementType`, `cause.causeType`, `generalPublicComment[].comment`,
  `temporarySpeedLimit` (km/h; 64.3736 = 40 mph), `complianceOption`, and `locationReference`
  with `posList` ("lat lon lat lon ..."), `locationDescription`, `roadName`,
  `directionOnLinearSection`.
- DVMS: `D2Payload.vmsControllerStatus[].vmsStatus[].vmsStatus` with
  `vmsMessage[].vmsMessage.{timeLastSet, displayAreaSettings[]...textLine}` and
  `vmsStatusExtensionG.{externalIdentifier, vmsLocation...latitude/longitude, roadName}`.

**The fixtures in `test/fixtures.ts` are built from those docs, not from a captured response.**
Once a key exists, capture real samples (`.claude/skills/capture-upstream-sample`) and add a
fixture test per feed.

## Quirks

- A planned record stays `planned` inside its window until confirmed active.
- Completed closures stay `active` for 7 days after they end: we drop anything whose
  `overallEndTime` has passed.
- Where planned and unplanned speed limits overlap, NH say show the lower.
- A cleared sign has no message; DVMS leaves out some instructional messages by design and
  never sends pictograms. `get_signs` says so.
- NTIS subscriber feeds are skipped (push-only, and sign-up pages are gone).
