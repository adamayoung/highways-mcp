---
name: add-tool
description: Add or change an MCP tool in highways-mcp the way the existing ones are built (schemas, runTool, READ_ONLY, attribution, TomTom budget, tests, README).
---

# Adding a tool

1. Pick the module in `src/tools/` (route, incidents, closures, signs, status) or make a new
   `ToolModule` and add it to `defaultToolModules` in `src/tools/index.ts` in README order. Update
   the tool list in `test/oauth/flow.test.ts`.
2. Register with `server.registerTool(name, { title, description, inputSchema, annotations:
READ_ONLY }, (args) => runTool(context, name, async () => ...))`. `inputSchema` is a
   `z.object({ ... })`, also when it takes nothing.
   - The description names the questions it answers in the user's words, points to sibling
     tools for nearby questions, and states its TomTom cost ("Costs 1 TomTom incidents request"
     or "No TomTom requests").
   - Reuse inputs from `src/tools/shared.ts`: `placeFields`/`placeInput`, `roadInput`,
     `directionInput`, `categoryInput`, `timeInput`. Resolve places with `resolvePlace` and show
     them with `placeView` (never echo the home location).
3. Data access:
   - National Highways: read snapshots via `nhItems(context, feeds)` or `context.nh.signs()`.
     Never call NH from a tool.
   - TomTom: only through `context.tomtom` (`incidents`, `route`). Catch `TomTomUnavailable`
     and `TomTomError` where the tool can still answer from NH, and add a `notes` line. Never
     store or log TomTom data or URLs.
   - Merge both with `mergeItems(nh, tomtom)` and show items with `itemView`.
4. Every answer: `asOf` (or `dataAsOf`), item ages, and `attribution: await attributions(context,
{ tomtom, nh })` reflecting what was actually used.
5. Errors: throw `ToolInputError` for bad input; `runTool` maps upstream errors to our own words.
   Pass audit details (counts, booleans; never places or times) as `jsonResult`'s second arg.
6. Tests in `test/tools/<module>.test.ts` with `connect()` from `test/tools/harness.ts`: assert
   the answer, the TomTom calls made (`t.tomtom.calls`), and that logs don't contain the key or
   `TT1 1AA`. Add fixture data to `test/fixtures.ts` with placeholder places only.
7. Update the README tools table (with TomTom cost), `SERVER_INSTRUCTIONS` in
   `src/mcp/server.ts` if the tool changes how a model should choose, and run `npm run check`.
