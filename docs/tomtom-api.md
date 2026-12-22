# TomTom

Checked 2026-12-10. The design doc has the sources.

## Allowance and terms

- Free tier is **per month**, shared by every key on the account: Incident Details 2,500,
  Routing 20,000, Map Display (which includes the Copyrights call) 20,000. Over it, requests are
  blocked until the next billing cycle unless prepaid credit is added.
- Terms 11.4: caching only within the response's `Cache-Control` max-age, and never to serve
  several users. So: on demand only, `MaxAgeCache`, nothing stored.
- 11.6.1: no database built from TomTom data. Merging with NH data per answer is fine;
  persisting the merged list is not.
- 17.3: attribution via the Copyrights API, text only (logos need written approval).
- 2.2: free use is "Evaluation Use". Unresolved whether a personal always-on server counts; worth
  an email to TomTom support.

## Budget

`TomTomBudget` counts requests per API per UK day and month (since the last restart) and refuses
past `TOMTOM_DAILY_INCIDENTS` (60) and `TOMTOM_DAILY_ROUTING` (500). Expected use is ~18 incident
requests a day (about 22% of the month) and ~14 routes (2%).

| Tool              | Requests              |
| ----------------- | --------------------- |
| `route_check`     | 1 route + 1 incidents |
| `get_travel_time` | 1 route               |
| `get_incidents`   | 1 incidents           |
| attribution       | 1 Copyrights a day    |

## Endpoints we call

- Incident Details v5: `GET https://api.tomtom.com/traffic/services/5/incidentDetails`
  `?key&bbox=minLon,minLat,maxLon,maxLat&fields={...}&language=en-GB&timeValidityFilter=present[,future]`.
  Box at most 10,000 km² (route_check skips TomTom incidents for longer routes). Categories are
  filtered locally: one request either way. Orbis v2 is the recommended successor (key in a
  header); switching is a change to `client.ts` and the field names in `parse.ts`
  (`lengthInMeters`, `delayInSeconds`, named enums, already accepted).
- Calculate Route v1: `GET /routing/1/calculateRoute/{lat,lon:lat,lon}/json?key&traffic=true`
  `&travelMode=car&routeType=fastest&computeTravelTimeFor=all&sectionType=traffic`
  `&routeRepresentation=polyline` plus `departAt` (or `now`) or `arriveAt` (RFC 3339). A 400
  whose `detailedError.code` is `NO_ROUTE_FOUND` or `MAP_MATCHING_FAILURE` is "no route"; any
  other 400 is our request being wrong (`TomTomError('rejected')`), and the code is logged, never
  TomTom's text. A 200 with an empty `routes` list is "no route" too; one we can't read is
  `upstream`.
- Copyrights v2: `GET /map/2/copyrights/caption.json?key` -> `copyrightsCaption`.

## Unknowns to check on the first live calls

- The `Cache-Control` TomTom actually sends for each endpoint (shown in `get_data_status`).
- Whether `arriveAt` with `computeTravelTimeFor=all` returns `historic` and `live` times as
  expected. The leave-by maths adds only `live - travelTime` (never below 0) for trips within
  two hours, so it's right whether or not `travelTime` already includes live traffic.
- Whether 403 means "bad key" or "allowance used up" in practice (we treat both as `auth`).
