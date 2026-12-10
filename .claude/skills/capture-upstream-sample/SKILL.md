---
name: capture-upstream-sample
description: Capture a real TomTom or National Highways response to check or extend the parsers and fixtures, without leaking keys or the home location.
---

# Capturing an upstream sample

Use this when a parser looks wrong against live data, or to replace the doc-derived NH fixtures
with real ones. The keys live in Key Vault or the developer's own environment; never paste them
into the repo, a commit, a PR, or a log.

1. Get the key into the shell without echoing it, e.g.
   `read -rs NH_KEY` (or `export NH_KEY="$(az keyvault secret show --vault-name <vault> -n nh-subscription-key --query value -o tsv)"`).
2. National Highways (counts against the 10-a-minute limit, so one call at a time):

   ```sh
   curl -sS -D headers.txt -H "Ocp-Apim-Subscription-Key: $NH_KEY" \
     -H 'X-Response-MediaType: application/json' \
     'https://api.data.nationalhighways.co.uk/roads/v2.0/closures?closureType=unplanned' > closures.json
   grep -i '^x-next' headers.txt
   ```

   DVMS needs `bBox=minLat,minLon,maxLat,maxLon`: use a public box (say around a city), not one
   centred on home.

3. TomTom (counts against the monthly allowance, so only a couple of calls):
   `curl -sS -D tt-headers.txt "https://api.tomtom.com/traffic/services/5/incidentDetails?key=$TT_KEY&bbox=-1.3,52.5,-1.0,52.7&language=en-GB" > incidents.json`.
   Note the `Cache-Control` header. Don't commit TomTom responses verbatim (terms 11.4): reduce
   them to a few hand-edited features with made-up ids and coordinates.
4. Before anything goes into `test/fixtures.ts`: trim to a handful of records, replace any
   coordinates near home with placeholder ones (the tests use lat 52.6, lon -0.7 to -0.3), and
   keep only the fields the parser reads plus a few unknown ones (to prove they pass).
5. Add or update a test in `test/nh/parse.test.ts` or `test/tomtom/tomtom.test.ts`, fix the
   reader in `src/nh/datex.ts`/`parse.ts` or `src/tomtom/upstream.ts`/`parse.ts`, and update
   `docs/national-highways-api.md` or `docs/tomtom-api.md` with what you learned. Delete the raw
   captures and `unset NH_KEY TT_KEY`.
