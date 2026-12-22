#!/usr/bin/env bash
# Creates or updates everything highways-mcp runs on. Run it from a clone of the repo, signed in
# to the Azure CLI as an Owner of the subscription and to the GitHub CLI as a repo admin:
#
#   PLAN_ID=/subscriptions/.../resourceGroups/<rg>/providers/Microsoft.Web/serverfarms/<plan> \
#   CUSTOM_DOMAIN=highways.example.com ALERT_EMAIL=you@example.com ./infra/setup.sh
#
# HOME_LOCATION is optional. Without it the assistant passes the user's location on every call,
# and motorway signs are pulled for the whole network instead of a box around home
# (or NH_DVMS_BBOX="minLat,minLon,maxLat,maxLon", also optional).
#
# Needs only the shared App Service plan from adamayoung/mcp-platform: no shared storage.
#
# Secrets go straight into Key Vault, never on a command line:
#   - oauth-token-key: random, written once (ROTATE=1 replaces it and signs everyone out)
#   - sign-in-passphrase: SIGN_IN_PASSPHRASE if set, else asked for, else a random one on the first
#     run (read it with: az keyvault secret show --vault-name <vault> -n sign-in-passphrase)
#   - tomtom-api-key: TOMTOM_API_KEY, or asked for. Without it TomTom tools say "not set up".
#   - nh-subscription-key: NH_SUBSCRIPTION_KEY (the primary key), or asked for. Without it
#     nothing is polled and /healthz/data reports "not_configured".
#
# It:
#   1. creates the resource group (default rg-highways-mcp, in the plan's region)
#   2. creates an Entra app registration + service principal for GitHub Actions, with one
#      federated credential: this repo's "production" environment (immutable-ID subject)
#   3. deploys infra/main.bicep: web app on the EXISTING plan, its identity, Key Vault,
#      Log Analytics, uptime test and alert
#   4. writes the secrets above
#   5. creates the GitHub "production" environment (main branch only) and sets the repo
#      secrets and variables the Deploy workflow reads
#
# Safe to re-run. A re-run keeps the image CI last deployed, and keeps the custom domain,
# HOME_LOCATION, NH_DVMS_BBOX, TOMTOM_DAILY_INCIDENTS, TOMTOM_DAILY_ROUTING and
# OAUTH_REDIRECT_URIS when they aren't set in the environment (CUSTOM_DOMAIN= with nothing after
# it removes the domain). Re-running with TOMTOM_API_KEY or NH_SUBSCRIPTION_KEY rotates that key.
# Once the custom domain is bound (infra/custom-domain.sh), re-run it to switch PUBLIC_URL and
# the uptime test.
set -euo pipefail

: "${PLAN_ID:?set PLAN_ID to the resource ID of the existing Linux App Service plan}"
RESOURCE_GROUP="${RESOURCE_GROUP:-rg-highways-mcp}"
APP_REG_NAME="${APP_REG_NAME:-highways-mcp-github-deploy}"
GH_ENVIRONMENT="${GH_ENVIRONMENT:-production}"
# Unset means "keep the domain the app already has" (looked up below); set but empty removes it.
CUSTOM_DOMAIN_GIVEN="${CUSTOM_DOMAIN+yes}"
CUSTOM_DOMAIN="${CUSTOM_DOMAIN:-}"
REPO="${REPO:-$(git remote get-url origin | sed -E 's#\.git$##; s#^.*github\.com[:/]##')}"
SECRET_NAME="oauth-token-key"
PASSPHRASE_SECRET="sign-in-passphrase"
TOMTOM_SECRET="tomtom-api-key"
NH_SECRET="nh-subscription-key"
cd "$(dirname "$0")/.."

retry() { # retry a command while new role assignments propagate
  for i in $(seq 1 12); do
    if "$@" 2>/dev/null; then return 0; fi
    [[ $i -lt 12 ]] || { "$@"; return; } # last try: show its error and return its status
    sleep 10
  done
}

SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
TENANT_ID="$(az account show --query tenantId -o tsv)"
ME="$(az ad signed-in-user show --query id -o tsv)"
LOCATION="$(az resource show --ids "$PLAN_ID" --query location -o tsv | tr -d ' ' | tr '[:upper:]' '[:lower:]')"
echo "Subscription: $(az account show --query name -o tsv)"
echo "Plan:         $PLAN_ID ($LOCATION)"

# The Deploy workflow and this script both write the web app; overlapping, the later write can
# restore stale app settings. Wait for any running deploy first.
for i in $(seq 1 40); do
  [[ -z "$(gh run list --repo "$REPO" --workflow deploy.yml --status in_progress --json databaseId --jq '.[].databaseId')" ]] && break
  [[ $i -lt 40 ]] || { echo "a Deploy run is still in progress; try again when it finishes" >&2; exit 1; }
  [[ $i -gt 1 ]] || echo "==> Waiting for the running Deploy workflow to finish"
  sleep 15
done

echo "==> Resource providers"
for ns in Microsoft.Web Microsoft.ManagedIdentity Microsoft.KeyVault Microsoft.OperationalInsights Microsoft.Insights Microsoft.AlertsManagement; do
  az provider register --namespace "$ns" --wait >/dev/null
done

echo "==> Resource group $RESOURCE_GROUP"
az group create --name "$RESOURCE_GROUP" --location "$LOCATION" -o none

echo "==> App registration $APP_REG_NAME"
CLIENT_ID="$(az ad app list --display-name "$APP_REG_NAME" --query '[0].appId' -o tsv)"
if [[ -z "$CLIENT_ID" ]]; then
  CLIENT_ID="$(az ad app create --display-name "$APP_REG_NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv)"
fi
SP_ID="$(az ad sp show --id "$CLIENT_ID" --query id -o tsv 2>/dev/null || true)"
if [[ -z "$SP_ID" ]]; then
  SP_ID="$(az ad sp create --id "$CLIENT_ID" --query id -o tsv)"
fi

# GitHub's immutable-ID subject survives renaming the owner or repo, so a re-created repo
# with the same name can't inherit the trust.
read -r OWNER_ID REPO_ID < <(gh api "repos/$REPO" --jq '"\(.owner.id) \(.id)"')
SUBJECT="repo:${REPO%%/*}@$OWNER_ID/${REPO#*/}@$REPO_ID:environment:$GH_ENVIRONMENT"
echo "==> Federated credential $SUBJECT"
if [[ -z "$(az ad app federated-credential list --id "$CLIENT_ID" --query "[?subject=='$SUBJECT'].name" -o tsv)" ]]; then
  az ad app federated-credential create --id "$CLIENT_ID" -o none --parameters "{
    \"name\": \"github-$GH_ENVIRONMENT\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"$SUBJECT\",
    \"audiences\": [\"api://AzureADTokenExchange\"],
    \"description\": \"GitHub Actions deploys from $REPO ($GH_ENVIRONMENT environment)\"
  }"
fi

# Keep what's live on a re-run.
APP_NAME="$(az webapp list -g "$RESOURCE_GROUP" --query "[?!contains(kind, 'functionapp')].name | [0]" -o tsv 2>/dev/null || true)"
params=("planId=$PLAN_ID" "deployerObjectId=$ME" "githubPrincipalId=$SP_ID")
BOUND=false
if [[ -n "$APP_NAME" ]]; then
  params+=("appName=$APP_NAME")
  setting() { az webapp config appsettings list -g "$RESOURCE_GROUP" -n "$APP_NAME" --query "[?name=='$1'].value | [0]" -o tsv; }
  if [[ -z "$CUSTOM_DOMAIN_GIVEN" ]]; then
    # Without this a re-run would put PUBLIC_URL (the OAuth issuer) and ALLOWED_HOSTS back on
    # the azurewebsites.net name and break the live domain. Take the bound hostname, or the
    # one already in ALLOWED_HOSTS if it isn't bound yet.
    CUSTOM_DOMAIN="$(az webapp config hostname list -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" \
      --query "[?!ends_with(name, '.azurewebsites.net')].name | [0]" -o tsv)"
    if [[ -z "$CUSTOM_DOMAIN" ]]; then
      ALLOWED="$(setting ALLOWED_HOSTS)"
      [[ "$ALLOWED" != *,* ]] || CUSTOM_DOMAIN="${ALLOWED#*,}"
    fi
    [[ -z "$CUSTOM_DOMAIN" ]] || echo "==> Keeping the custom domain $CUSTOM_DOMAIN (CUSTOM_DOMAIN= removes it)"
  fi
  IMAGE="$(az webapp config show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query linuxFxVersion -o tsv)"
  [[ "$IMAGE" == DOCKER\|* ]] && params+=("image=${IMAGE#DOCKER|}")
  HOME_LOCATION="${HOME_LOCATION-$(setting HOME_LOCATION)}"
  NH_DVMS_BBOX="${NH_DVMS_BBOX-$(setting NH_DVMS_BBOX)}"
  TOMTOM_DAILY_INCIDENTS="${TOMTOM_DAILY_INCIDENTS-$(setting TOMTOM_DAILY_INCIDENTS)}"
  TOMTOM_DAILY_ROUTING="${TOMTOM_DAILY_ROUTING-$(setting TOMTOM_DAILY_ROUTING)}"
  OAUTH_REDIRECT_URIS="${OAUTH_REDIRECT_URIS-$(setting OAUTH_REDIRECT_URIS)}"
  if [[ -n "$CUSTOM_DOMAIN" && -n "$(az webapp config hostname list -g "$RESOURCE_GROUP" --webapp-name "$APP_NAME" \
       --query "[?name=='$CUSTOM_DOMAIN' && sslState=='SniEnabled'].name" -o tsv)" ]]; then
    BOUND=true
  fi
else
  params+=("image=ghcr.io/$(tr '[:upper:]' '[:lower:]' <<<"$REPO"):latest")
fi
params+=("customDomain=$CUSTOM_DOMAIN" "customDomainBound=$BOUND" "homeLocation=${HOME_LOCATION:-}"
  "nhDvmsBbox=${NH_DVMS_BBOX:-}"
  "tomtomDailyIncidents=${TOMTOM_DAILY_INCIDENTS:-60}" "tomtomDailyRouting=${TOMTOM_DAILY_ROUTING:-500}"
  "oauthRedirectUris=${OAUTH_REDIRECT_URIS:-}")
# The uptime alert waits for a deployed app, so a fresh setup doesn't email about a container
# that hasn't been pushed yet. ENABLE_ALERT=1 forces it on.
if [[ -n "${ALERT_EMAIL:-}" && ( -n "$APP_NAME" || "${ENABLE_ALERT:-}" == "1" ) ]]; then
  params+=("alertEmail=$ALERT_EMAIL")
fi

echo "==> Deploying infra/main.bicep"
az bicep install >/dev/null 2>&1 || true
OUT="$(az deployment group create -g "$RESOURCE_GROUP" --name "setup-$(date +%Y%m%d%H%M%S)" \
  --template-file infra/main.bicep --parameters "${params[@]}" --query properties.outputs -o json)"
out() { python3 -c "import json,sys; print(json.load(sys.stdin)['$1']['value'])" <<<"$OUT"; }
APP_NAME="$(out appName)"
KEY_VAULT_NAME="$(out keyVaultName)"

retry az keyvault secret list --vault-name "$KEY_VAULT_NAME" -o none
# has_secret NAME: true if it exists, false only if Key Vault says it doesn't. Any other failure
# stops the script, so a blip can't make it replace the token key or passphrase (signing
# everyone out).
has_secret() {
  local err
  if err="$(az keyvault secret show --vault-name "$KEY_VAULT_NAME" --name "$1" --query id -o none 2>&1)"; then
    return 0
  fi
  if grep -qiE 'SecretNotFound|was not found' <<<"$err"; then return 1; fi
  echo "Could not check Key Vault secret $1, so nothing was changed. Try again." >&2
  exit 1
}
if [[ "${ROTATE:-}" == "1" ]] || ! has_secret "$SECRET_NAME"; then
  echo "==> Writing a new $SECRET_NAME"
  # Through a private temp file, so the key isn't on a command line or in shell history.
  TMP="$(umask 077 && mktemp)"
  trap 'rm -f "$TMP"' EXIT
  printf '%s' "$(openssl rand -base64 32)" >"$TMP"
  retry az keyvault secret set --vault-name "$KEY_VAULT_NAME" --name "$SECRET_NAME" \
    --file "$TMP" --encoding utf-8 --content-type "base64 AES-256 key" -o none
  rm -f "$TMP"
  RESTART=1
else
  echo "==> $SECRET_NAME already exists (ROTATE=1 to replace it; that signs everyone out)"
fi

# write_secret NAME CONTENT_TYPE: the value comes on stdin, through a private temp file, so it is
# never on a command line or in shell history.
write_secret() {
  local tmp
  tmp="$(umask 077 && mktemp)"
  cat >"$tmp"
  # Remove the file whether or not the write works (errexit would skip a plain rm).
  if ! retry az keyvault secret set --vault-name "$KEY_VAULT_NAME" --name "$1" \
    --file "$tmp" --encoding utf-8 --content-type "$2" -o none; then
    rm -f "$tmp"
    return 1
  fi
  rm -f "$tmp"
}
ask() { # ask PROMPT: read a secret from the terminal without echoing it
  local value
  read -r -s -p "$1 (not shown): " value
  echo >&2
  printf '%s' "$value"
}

if [[ -z "${SIGN_IN_PASSPHRASE:-}" ]] && ! has_secret "$PASSPHRASE_SECRET" && [[ -t 0 ]]; then
  SIGN_IN_PASSPHRASE="$(ask "Sign-in passphrase, 12+ characters (empty for a random one)")"
fi
if [[ -n "${SIGN_IN_PASSPHRASE:-}" ]]; then
  [[ ${#SIGN_IN_PASSPHRASE} -ge 12 ]] || { echo "the passphrase needs 12 or more characters" >&2; exit 1; }
  echo "==> Writing $PASSPHRASE_SECRET"
  printf '%s' "$SIGN_IN_PASSPHRASE" | write_secret "$PASSPHRASE_SECRET" "sign-in passphrase"
  unset SIGN_IN_PASSPHRASE
  RESTART=1
elif ! has_secret "$PASSPHRASE_SECRET"; then
  echo "==> Writing a random $PASSPHRASE_SECRET"
  openssl rand -base64 18 | tr -d '\n' | write_secret "$PASSPHRASE_SECRET" "sign-in passphrase"
  NEW_PASSPHRASE=1
  RESTART=1
else
  echo "==> $PASSPHRASE_SECRET already exists (set SIGN_IN_PASSPHRASE to change it; that signs everyone out)"
fi

for pair in "TOMTOM_API_KEY:$TOMTOM_SECRET:TomTom API key" \
            "NH_SUBSCRIPTION_KEY:$NH_SECRET:National Highways subscription key (primary)"; do
  var="${pair%%:*}"; rest="${pair#*:}"; name="${rest%%:*}"; label="${rest#*:}"
  value="${!var:-}"
  if [[ -z "$value" ]] && ! has_secret "$name" && [[ -t 0 ]]; then
    value="$(ask "$label (empty to skip for now)")"
  fi
  if [[ -n "$value" ]]; then
    echo "==> Writing $name"
    printf '%s' "$value" | write_secret "$name" "$label"
    RESTART=1
  elif ! has_secret "$name"; then
    echo "==> $name not set: the app runs without it until you re-run with $var"
  fi
  unset value "$var"
done
# App Service caches a Key Vault reference that failed (e.g. "secret not found" before the secret
# was written) for up to a day; a restart alone doesn't clear it. Refresh the references first.
refresh_and_restart() { # refresh_and_restart SITE_NAME
  az rest --method post -o none \
    --url "https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RESOURCE_GROUP/providers/Microsoft.Web/sites/$1/config/configreferences/appsettings/refresh?api-version=2022-03-01" \
    || echo "    (could not refresh Key Vault references for $1; restarting anyway)"
  az webapp restart -g "$RESOURCE_GROUP" -n "$1" -o none
}
[[ "${RESTART:-}" != "1" ]] || refresh_and_restart "$APP_NAME"

echo "==> GitHub environment $GH_ENVIRONMENT (main branch only) and Actions settings"
gh api -X PUT "repos/$REPO/environments/$GH_ENVIRONMENT" --input - >/dev/null <<EOT
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOT
if ! gh api "repos/$REPO/environments/$GH_ENVIRONMENT/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx main; then
  gh api -X POST "repos/$REPO/environments/$GH_ENVIRONMENT/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi
gh secret set AZURE_CLIENT_ID --repo "$REPO" --body "$CLIENT_ID"
gh secret set AZURE_TENANT_ID --repo "$REPO" --body "$TENANT_ID"
gh secret set AZURE_SUBSCRIPTION_ID --repo "$REPO" --body "$SUBSCRIPTION_ID"
gh variable set AZURE_RESOURCE_GROUP --repo "$REPO" --body "$RESOURCE_GROUP"
gh variable set AZURE_APP_NAME --repo "$REPO" --body "$APP_NAME"

cat <<EOT

Done.
  Web app:   $APP_NAME ($(out defaultHostName))
  MCP URL:   $(out mcpUrl)
  Key Vault: $KEY_VAULT_NAME
EOT
if [[ "${NEW_PASSPHRASE:-}" == "1" ]]; then
  echo "  Sign-in passphrase: az keyvault secret show --vault-name $KEY_VAULT_NAME -n $PASSPHRASE_SECRET --query value -o tsv"
fi
if [[ -n "$CUSTOM_DOMAIN" && "$BOUND" != "true" ]]; then
  cat <<EOT

DNS records for $CUSTOM_DOMAIN (full names; not proxied, e.g. Cloudflare "DNS only"), then
run infra/custom-domain.sh and this script again:
  CNAME  $CUSTOM_DOMAIN          $(out defaultHostName)
  TXT    asuid.$CUSTOM_DOMAIN    $(out customDomainVerificationId)
EOT
fi
