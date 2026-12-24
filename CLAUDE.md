# CLAUDE.md

Read-only MCP server for England traffic, served over the MCP Streamable HTTP transport.
TomTom (Incident Details v5, Calculate Route v1, Copyrights v2) is called on demand; National
Highways (Closures v2, DVMS, Speed Managed Areas) is polled and held in memory. TypeScript, ESM,
Node >= 22, the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`, `node`, `express`),
Express 5, zod 4, vitest. A copy of
`adamayoung/fuel-mcp` (auth, OAuth, audit, infra) without its collector or storage.
`README.md` has the user docs, `docs/deploy.md` the Azure setup, `docs/tomtom-api.md` and
`docs/national-highways-api.md` the upstream facts and quirks. The design doc is linked from
`docs/design.md`.

## Commands

```sh
npm ci
npm run check        # typecheck + lint + format:check + tests. THE gate: run before every commit/PR
npm run format       # prettier --write
npm run dev          # tsx watch src/index.ts on 0.0.0.0:3000
npm run build        # tsc -> dist/
```

## Non-negotiable rules

1. **Read-only.** Every tool registers with `READ_ONLY` (`src/tools/result.ts`) and wraps its
   body in `runTool`.
2. **TomTom terms.** Never poll, warm or prefetch TomTom (no timers, nothing at startup). Cache
   a TomTom answer only for its own `Cache-Control: max-age` (`MaxAgeCache`, capped at 60 s for
   incidents and 120 s for routes; no header, no caching). Never write TomTom data anywhere
   (files, Blob, Table, logs): merging with NH data happens per answer, in memory. Every answer
   carrying TomTom data includes `context.tomtom.attribution()` (Copyrights API, daily). Text
   attribution only: no logos.
3. **TomTom budget.** Every real TomTom request goes through `TomTomBudget.take` (in
   `TomTomService`). Never add a call path that skips it. Don't use `maxAlternatives`: we don't
   know if alternatives cost extra. A new tool's TomTom cost goes in the README table.
4. **National Highways rate limit.** 10 calls a minute per key. All NH calls go through the one
   `NhClient` queue (6.5 s spacing). Every page counts. Never call NH from a tool handler: tools
   read `NhStore` snapshots only. Every answer with NH data carries
   "Powered by National Highways' Transport Data Feeds".
5. **Secrets never logged or returned:** `TOMTOM_API_KEY`, `NH_SUBSCRIPTION_KEY`,
   `SIGN_IN_PASSPHRASE`, `OAUTH_TOKEN_KEY`. TomTom v5 puts the key in the query string, so never
   log a TomTom URL (log the API name and status). Upstream error text is never passed through
   (`TomTomError`, `NhError` carry our words). `no-console` is a lint error.
6. **`HOME_LOCATION` is personal and optional.** Production runs without it: the assistant
   passes the user's location, and `serverInstructions(hasHome)` says so. Every tool must work
   with an explicit place and no home. When set, it's never in a tool result (answers say "home"), log line, audit
   line, test fixture or commit. The repo is public: use placeholders (`TT1 1AA`, `Testtown`).
   TomTom routing URLs contain coordinates, which is another reason never to log them.
7. **Defensive parsing.** NH's DATEX JSON shape has changed before; `src/nh/datex.ts` finds
   fields by name at any depth and `situationItems`/`signs` parse records one by one. TomTom
   schemas in `src/tomtom/upstream.ts` are `z.looseObject` with everything optional. One bad
   record never drops a batch.
8. **Relevance over volume.** Answers are quoted by an assistant, so lists go biggest impact
   first (`byImpact`), summaries name the road, place and delay (`summariseItems`), and
   `route_check` only counts items running along the route in its direction (`alongRoute`), not
   a buffer around it.
9. **Tests make no live calls.** `test/fixtures.ts` has fake postcodes.io, TomTom and DATEX
   payloads; `test/tools/harness.ts` wires a real `TomTomService` to the fake fetch and a
   `StaticNhSource`.

## Layout

```
src/tomtom/   client.ts (URLs, errors), upstream.ts (raw schemas), parse.ts (-> TrafficItem,
              RouteResult), cache.ts (MaxAgeCache), budget.ts (daily caps), source.ts (the facade
              tools use: budget + cache + attribution)
src/nh/       client.ts (queue, x-next paging), datex.ts (forgiving DATEX readers), parse.ts
              (situations -> TrafficItem, DVMS -> Sign), store.ts (NhStore polling schedule)
src/traffic/  types.ts (TrafficItem, Sign), roads.ts (road numbers, directions), merge.ts
              (TomTom + NH de-duplication), dedupe.ts (NH duplicates), impact.ts (ranking by
              delay, kind and road class), along.ts (is an item on the route, in its direction),
              geometry.ts (items drawn with several lines)
src/geo/      geo.ts (distances, boxes, bearings), time.ts (UK time)
src/tools/    route.ts (route_check, get_travel_time), incidents.ts, closures.ts, signs.ts,
              status.ts, shared.ts (places, item views, attribution), result.ts (errors)
src/mcp/      server.ts (McpServer per request, limits + audit around every tool), sdkLog.ts (SDK
              diagnostics without client text)
src/http/     app.ts (Express app, health), mcp.ts (/mcp in both protocol generations)
src/auth, oauth  passphrase sign-in on the stateless OAuth server (same as fuel-mcp)
infra/        main.bicep, setup.sh, custom-domain.sh
.claude/skills/  add-tool, capture-upstream-sample
```

## Hosting

- The web app runs on the shared plan `asp-mcp-uksouth` from `adamayoung/mcp-platform`
  (in `rg-mcp-shared`), one instance. No shared storage in v1.
- Everything else is in `rg-highways-mcp`, created by `infra/setup.sh`. Deploy only ships code.
- Domain `highways.adam-young.co.uk`: Cloudflare CNAME, DNS only (grey cloud), plus the
  `asuid.highways` TXT; App Service managed certificate (`infra/custom-domain.sh`).

## MCP protocol versions

`/mcp` serves 2026-07-28 (`createMcpHandler`) and the older `initialize` clients (a stateless
transport with JSON answers) from the same tools; `test/http/mcp.test.ts` runs both. Log SDK errors
only through `logSdkError`: their messages quote the client's request, which can hold places.
The OAuth server uses `@modelcontextprotocol/server-legacy/auth`, a frozen copy of the v1 router
that the SDK plans to drop in v3.

## Not built yet

- Phase 2: Street Manager (DfT) for local roadworks, via an SNS webhook and Table storage in the
  shared account. Only if a two-week check shows TomTom missing local works. See the design doc.
- A junction gazetteer from OpenStreetMap (would need "© OpenStreetMap contributors").
- NH `modifiedSinceDateTime` deltas: v1 re-pulls each window in full (fine at 1-2 pages).

## Workflow

Branch, PR against `main`, squash-merge once CI is green. `npm run check` before every push.
