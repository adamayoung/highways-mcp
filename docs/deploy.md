# Deploying to Azure

## Shared pieces (adamayoung/mcp-platform)

- App Service plan `asp-mcp-uksouth` in `rg-mcp-shared`. Keep it at one instance: rate limits,
  the TomTom budget and the National Highways snapshots live in memory.
- No shared storage in v1.

## Keys you need first

| Key                   | Where                                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TOMTOM_API_KEY`      | [developer.tomtom.com](https://developer.tomtom.com) dashboard: create an app (key) with the Traffic and Routing APIs ticked. Free tier, no card needed.                                                 |
| `NH_SUBSCRIPTION_KEY` | [developer.data.nationalhighways.co.uk](https://developer.data.nationalhighways.co.uk): Data Services > Subscriptions, one subscription to Closures v2, DVMS and SMA; copy the primary key from Profile. |

Both go straight into Key Vault through `setup.sh`; never put them in a file in the repo.

## One-time setup

Signed in to the Azure CLI as a subscription Owner and the GitHub CLI as a repo admin:

```bash
PLAN_ID=$(az appservice plan show -g rg-mcp-shared -n asp-mcp-uksouth --query id -o tsv) \
CUSTOM_DOMAIN=highways.adam-young.co.uk \
ALERT_EMAIL="<you>" \
  ./infra/setup.sh
```

`HOME_LOCATION` is optional and left out here: the assistant already knows where you are, so
the server instructions and tool descriptions tell it to pass your location on every call.
Without it, motorway signs are pulled for the whole network every 10 minutes instead of a box
around home every 3. If you want a box, re-run `setup.sh` with `HOME_LOCATION` or
`NH_DVMS_BBOX="minLat,minLon,maxLat,maxLon"`; later re-runs keep it.

It asks for the sign-in passphrase, the TomTom key and the NH key without echoing them (or takes
`SIGN_IN_PASSPHRASE`, `TOMTOM_API_KEY`, `NH_SUBSCRIPTION_KEY` from the environment), and creates
`rg-highways-mcp` with:

| Resource                     | What for                                               |
| ---------------------------- | ------------------------------------------------------ |
| Web app `highways-mcp-*`     | The MCP server container (ghcr.io), on the shared plan |
| Key Vault `kv-hwy-mcp-*`     | OAuth key, sign-in passphrase, TomTom key, NH key      |
| Managed identity             | Reads the vault's secrets                              |
| Log Analytics, App Insights  | Logs, uptime test on `/healthz/data`, alert email      |
| GitHub OIDC app registration | Website Contributor on the web app only, `production`  |

Then make the ghcr package public once (the Deploy workflow says how if it isn't) and run
**Deploy**, or merge to `main`.

## Custom domain (Cloudflare)

`setup.sh` prints the two records. In Cloudflare DNS for `adam-young.co.uk`:

| Type  | Name             | Content                                   | Proxy                 |
| ----- | ---------------- | ----------------------------------------- | --------------------- |
| CNAME | `highways`       | `highways-mcp-<unique>.azurewebsites.net` | DNS only (grey cloud) |
| TXT   | `asuid.highways` | the app's `customDomainVerificationId`    | n/a                   |

Then:

```bash
./infra/custom-domain.sh highways.adam-young.co.uk
CUSTOM_DOMAIN=highways.adam-young.co.uk PLAN_ID=... ./infra/setup.sh   # switches PUBLIC_URL
```

Later re-runs of `setup.sh` keep the domain without `CUSTOM_DOMAIN`: it's read back from the
app's hostname bindings (or `ALLOWED_HOSTS`). `CUSTOM_DOMAIN=` with nothing after it removes it.

Keep the proxy off: App Service issues and renews the managed certificate by checking the CNAME
points straight at `*.azurewebsites.net`. With the orange cloud on, renewals fail silently and
the site breaks when the certificate expires. Don't add Cloudflare caching or page rules: OAuth
endpoints and `/mcp` must not be cached.

## Other MCP clients (Muse)

Claude's and ChatGPT's OAuth callbacks are built in (ChatGPT's stable one and its
`https://chatgpt.com/connector/oauth/<id>` fallback). Any other app's callback must be in
`OAUTH_REDIRECT_URIS`, or its registration gets a 400 and the log shows
`oauth register rejected` with the address it tried. Meta Muse uses
`https://agent.meta.ai/api/hatch/oauth/callback`. Meta doesn't publish it; it's the value the
other MCP servers use. Set it once with `OAUTH_REDIRECT_URIS=... ./infra/setup.sh` (later
re-runs keep it).

## Rotating a key

Re-run `setup.sh` with `TOMTOM_API_KEY=...` or `NH_SUBSCRIPTION_KEY=...`; it writes the new
secret, refreshes the Key Vault references and restarts the app. National Highways deactivates
accounts after 12 months unused; the polling keeps it alive.

## Checking it

- `GET /healthz`: liveness and the image's git SHA.
- `GET /healthz/data`: 200 once every National Highways feed has loaded and none is stale;
  `not_configured` without the NH key. The uptime test watches this.
- `get_data_status`: per-feed status, TomTom requests today, and the Cache-Control TomTom sent.
