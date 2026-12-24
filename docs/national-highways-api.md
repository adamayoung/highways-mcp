# National Highways Developer Portal

Checked 2026-12-10. Base `https://api.data.nationalhighways.co.uk`.

## Common

- Headers: `Ocp-Apim-Subscription-Key: <key>`, `X-Response-MediaType: application/json`
  (default is XML). One subscription can cover all three APIs.
- Paging: first call without `pageCursor`; follow `x-next` until it's absent. `NhClient`
  accepts a full URL (same host, https only) or a bare cursor. Page size isn't documented: log
  `pages` per feed on day one (`nh feed loaded` lines, and `get_data_status`).
- Limit: 10 calls a minute per key; every page is a call. One queue, 6.5 s apart. 429 honours
  `Retry-After` (default 60 s) and holds back every feed, since they share the key. 401/403
  backs off 30 minutes, but only for the feeds on that endpoint: a key can be subscribed to
  some products and not others. A feed held back shows the same `lastError`. Paging stops at 60
  pages, or at an `x-next` we won't follow (another host, plain http, the page we're on); either
  way the feed shows `truncated` in `get_data_status` (seen live 2026-12-11: 10 pages for planned closures, 5 for national signs).
- Licence: OGL-style with NH amendments; must show "Powered by National Highways' Transport
  Data Feeds". No caching restriction, so polling and holding in memory is fine.
- Accounts are deactivated after 12 months unused.

## Feeds and schedule (`src/nh/store.ts`)

| Feed                 | Endpoint                                                     | Every  | Window                                    |
| -------------------- | ------------------------------------------------------------ | ------ | ----------------------------------------- |
| `closures_unplanned` | `/roads/v2.0/closures?closureType=unplanned`                 | 5 min  | now-24h to now+2h                         |
| `speed_unplanned`    | `/sma/v1.0/speedManagedAreas?speedRestrictionType=unplanned` | 5 min  | now-24h to now+2h                         |
| `signs`              | `/dvms/v1.0/vms?bBox=minLat,minLon,maxLat,maxLon`            | 3 min  | box around home, or national every 10 min |
| `closures_planned`   | `/roads/v2.0/closures?closureType=planned`                   | 30 min | now to now+14d                            |
| `speed_planned`      | `/sma/v1.0/speedManagedAreas?speedRestrictionType=planned`   | 60 min | now to now+14d                            |

The live feeds look back 24 hours, not 6: an unplanned record's published validity is its start
plus 15 minutes (see Quirks), so if NH filters on that, a short window would drop a closure that
has been running longer than the window. Not verified which way NH filters; if the wider window
brings back incidents that are over, narrow it again.

`startDateTime`/`endDateTime` are sent as UTC to the second with **no zone suffix**
(`2026-12-10T08:00:00`, `nhDateTime` in `src/geo/time.ts`). Verified live on 2026-12-10: a
trailing `Z` gets a 422. Not known yet: whether NH reads a zoneless time as UTC or UK time. The
windows are wide enough that an hour either way doesn't matter, but check this in summer time.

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
  `overallEndTime` has passed. Planned records only, see the next point.
- Unplanned closures and speed limits (seen live 2026-12-10) all have an `overallEndTime`
  exactly 15 minutes after `overallStartTime`, even while `active` and still being updated.
  So for an unplanned record that's `active` we ignore the end time (keep it, show no end).
  `suspended` records are dropped: that it means finished is our reading of the data, not
  documented.
- Each night of a run of overnight works is its own record (seen live 2026-12-11: the same slip
  road closed 21:00 to 05:00 on consecutive nights under different ids). So a record spanning
  several days is one continuous closure, and only a record that starts in the evening and ends
  the next morning is marked `overnight`.
- Unplanned records have no usable end, so tools only count them for a window or trip starting
  within two hours (`happensDuring` in `src/tools/shared.ts`).
- Some records are months stale (an `active` closure last updated in March, seen live). Records
  already under way and not updated for 28 days are dropped (`STALE_AFTER_MS`).
- The same closure can appear under several ids. `dedupeItems` keeps one per road, direction,
  kind and start/end hour within ~300 m.
- Planned lane closures come through with a management type that isn't a lane one (seen live
  2026-12-22: "M25 Clockwise, Jct 26 to Jct 27 lane 1 closure" was read as roadworks). We don't
  know which type NH sends, so `kindOf` falls back to the words of the public comment. A sample
  would settle it. DATEX's `overnightClosures` and `intermittentShortTermClosures` don't say what
  is closed, so they're lane closures unless the comment says carriageway, road or full closure.
- One closure's location is often many `posList`s (seen live 2026-12-22: over 30 for "M25
  clockwise Jct 23 to Jct 25 carriageway and slip road closure"), in no order, each with its own
  description. `stretchesOf` makes one item per road and carriageway, with every line in
  `TrafficItem.lines`; only pieces that touch are joined. A record covering both carriageways
  becomes `nh:ID#1` and `nh:ID#2`.
- Unplanned NH records were about 20 minutes old at best, so TomTom is fresher for new
  incidents.
- Where planned and unplanned speed limits overlap, NH say show the lower.
- A scheme with a speed limit is in both feeds under the same id (seen live 2026-12-24): as works in
  Closures and as a limit in Speed Managed Areas. We list it once (`joinSameRecord`).
- A cleared sign has no message; DVMS leaves out some instructional messages by design.
- Text lines can hold pictogram codes like `[hca1]` (seen live). Their meanings aren't
  published, so `signText` strips them; a sign showing only a code reads `(symbol only)`.
- NTIS subscriber feeds are skipped (push-only, and sign-up pages are gone).
