# Highways MCP

A read-only [MCP](https://modelcontextprotocol.io) server for traffic in England. Ask an
assistant "how's my drive to Peterborough for 9:30?", "anything on the A1 this morning?" or "is
the A47 shut overnight this week?". Live incidents and travel times come from
[TomTom](https://developer.tomtom.com); closures, roadworks, temporary speed limits and motorway
signs from [National Highways](https://developer.data.nationalhighways.co.uk). Served over
Streamable HTTP with its own OAuth sign-in (a passphrase), so Claude (web, desktop, mobile) and
Claude Code can connect.

Powered by National Highways' Transport Data Feeds. Traffic and routing © TomTom.

## How it works

```
National Highways APIs ──polled (3-60 min)──> NhStore (in memory)  ─┐
  Closures v2, DVMS, Speed Managed Areas                            │
                                                                    ├─> tools ──> MCP clients (OAuth)
TomTom Incident Details v5, Calculate Route ──on demand, per call ──┘
  (kept only for the response's own Cache-Control max-age)
postcodes.io ── postcode / town -> lat, lon (cached a day)
```

- **National Highways** (Developer Portal, DATEX II as JSON) is polled in the background by one
  request queue spaced 6.5 s apart, so all feeds together stay under the 10-calls-a-minute key
  limit. Unplanned closures and speed limits every 5 minutes, signs every 3, planned closures
  every 30 and planned speed limits hourly. Each feed keeps its last good snapshot. Only DVMS
  filters by area upstream; the rest is pulled nationally and filtered here.
- **TomTom** is never polled or warmed: its terms only allow caching within the response's
  Cache-Control max-age, and its free tier is monthly (2,500 Incident Details, 20,000 routes). A
  soft daily cap (60 and 500 by default) keeps a chatty model from spending the month. Past the
  cap, tools answer with National Highways data and say what is missing.
- When both sources report the same event (same road, within ~300 m, overlapping times,
  compatible kinds) they're merged into one item, per answer, never stored.

## Tools

| Tool                   | Answers                                                   | TomTom requests       |
| ---------------------- | --------------------------------------------------------- | --------------------- |
| `route_check`          | "How's my drive to X for 9:30?": time, leave-by, on route | 1 route + 1 incidents |
| `get_travel_time`      | "How long to X right now?", "When should I leave?"        | 1 route               |
| `get_incidents`        | "Anything on the A1 this morning?"                        | 1 incidents           |
| `get_planned_closures` | "Is the A47 shut overnight this week?"                    | 0                     |
| `get_signs`            | "What do the A1 signs say?"                               | 0                     |
| `get_data_status`      | Feed freshness and TomTom requests used today             | 0                     |

Places are a postcode, outcode, town name or `lat`/`lon`. `HOME_LOCATION` is optional: when it's
set, a call with no place (or no `from`) uses it and answers call it "home"; when it isn't, the
server instructions tell the assistant to pass the user's location every time. Times without an offset are UK time; `"09:30"`
means today. Every answer carries its attribution lines and how old each item is.

What's happening now (TomTom incidents, unplanned National Highways records, signs) only counts
for a trip or window starting within two hours: `route_check` for a later trip checks planned
closures only and makes no incidents request. "Nothing reported" is only said when a source was
actually checked; otherwise the answer says what couldn't be.

## Running locally

```sh
npm ci
cp .env.example .env   # set OAUTH_TOKEN_KEY and SIGN_IN_PASSPHRASE; the upstream keys are optional
npm run dev            # http://localhost:3000/mcp
npm run check          # typecheck, lint, format, tests
```

Without `NH_SUBSCRIPTION_KEY` nothing is polled; without `TOMTOM_API_KEY` the TomTom tools say
they aren't set up. Tests make no live calls.

## Deploying

See [docs/deploy.md](docs/deploy.md). In short: the shared App Service plan comes from
`adamayoung/mcp-platform`; `infra/setup.sh` (run once as an Owner) creates the rest; merging to
`main` ships the container.

## More

- [docs/tomtom-api.md](docs/tomtom-api.md): endpoints, terms and budget.
- [docs/national-highways-api.md](docs/national-highways-api.md): feeds, DATEX JSON and quirks.
- [CLAUDE.md](CLAUDE.md): rules for working on the code.
