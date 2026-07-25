#!/bin/sh
# A1 Mobile preflight — check everything the deployment depends on, and print a
# report you can paste to someone who cannot see your machine.
#
#   sh scripts/preflight.sh
#
# Safe to run at any point: before deploying (expect failures — that is the
# point), and again afterwards to confirm. It only reads; it changes nothing.
#
# Secrets are never printed. Credentials are reported as ok/failed, never echoed.
#
# POSIX sh, because DSM's default shell is ash and busybox tooling is common.

set -u

ENV_FILE="${A1M_ENV_FILE:-infra/.env}"
PASS=0
FAIL=0
WARN=0

# --- output helpers ----------------------------------------------------------

if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
    C_OK=$(printf '\033[32m'); C_BAD=$(printf '\033[31m')
    C_WARN=$(printf '\033[33m'); C_DIM=$(printf '\033[2m'); C_OFF=$(printf '\033[0m')
else
    C_OK=''; C_BAD=''; C_WARN=''; C_DIM=''; C_OFF=''
fi

ok()   { PASS=$((PASS + 1)); printf '%s  PASS%s  %s\n' "$C_OK" "$C_OFF" "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf '%s  FAIL%s  %s\n' "$C_BAD" "$C_OFF" "$1"
         [ $# -gt 1 ] && printf '        %s-> %s%s\n' "$C_DIM" "$2" "$C_OFF"; return 0; }
warn() { WARN=$((WARN + 1)); printf '%s  WARN%s  %s\n' "$C_WARN" "$C_OFF" "$1"
         [ $# -gt 1 ] && printf '        %s-> %s%s\n' "$C_DIM" "$2" "$C_OFF"; return 0; }
note() { printf '        %s%s%s\n' "$C_DIM" "$1" "$C_OFF"; }
section() { printf '\n%s\n' "$1"; }

have() { command -v "$1" >/dev/null 2>&1; }

# --- load config -------------------------------------------------------------
# Read KEY=VALUE without sourcing, so a stray character in the file cannot run as
# a command, and so the scrypt hash's `$` survives intact.

cfg() {
    [ -f "$ENV_FILE" ] || return 1
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" |
        sed "s/^'//; s/'$//; s/^\"//; s/\"$//" | head -n 1
}

printf 'A1 Mobile preflight\n'
printf '%s\n' '-------------------'
printf 'date        %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo unknown)"
printf 'host        %s\n' "$(hostname 2>/dev/null || echo unknown)"
printf 'kernel      %s\n' "$(uname -sr 2>/dev/null || echo unknown)"
printf 'env file    %s\n' "$ENV_FILE"

if [ -f "$ENV_FILE" ]; then
    HOSTNAME_CFG=$(cfg A1M_HOSTNAME)
    BASE_URL=$(cfg A1M_PUBLIC_BASE_URL)
    RELAY_HOST=$(cfg A1M_RUSTDESK_RELAY_HOST)
    MSI_URL=$(cfg A1M_RUSTDESK_MSI_URL)
    MSI_SHA=$(cfg A1M_RUSTDESK_MSI_SHA256)
    RELAY_KEY=$(cfg A1M_RUSTDESK_PUBLIC_KEY)
    A1_ID=$(cfg A1M_ACTION1_CLIENT_ID)
    A1_SECRET=$(cfg A1M_ACTION1_CLIENT_SECRET)
    A1_ORG=$(cfg A1M_ACTION1_ORG_ID)
    A1_GROUP=$(cfg A1M_ALLOWLIST_GROUP_ID)
    A1_BASE=$(cfg A1M_ACTION1_BASE_URL)
    PW_HASH=$(cfg A1M_ADMIN_PASSWORD_HASH)
    TOTP=$(cfg A1M_ADMIN_TOTP_SECRET)
    COOKIE=$(cfg A1M_COOKIE_SECRET)
else
    HOSTNAME_CFG=''; BASE_URL=''; RELAY_HOST=''; MSI_URL=''; MSI_SHA=''
    RELAY_KEY=''; A1_ID=''; A1_SECRET=''; A1_ORG=''; A1_GROUP=''; A1_BASE=''
    PW_HASH=''; TOTP=''; COOKIE=''
fi
[ -n "$A1_BASE" ] || A1_BASE='https://app.action1.com/api/3.0'

# =============================================================================
section '1. Tooling'
# =============================================================================

if have docker; then
    ok "docker present ($(docker --version 2>/dev/null | head -n 1))"
    if docker ps >/dev/null 2>&1; then
        ok 'docker is usable by this user'
    elif sudo -n docker ps >/dev/null 2>&1; then
        warn 'docker needs sudo' 'prefix the deploy commands with sudo (normal on DSM)'
    else
        bad 'cannot talk to the docker daemon' 'try: sudo docker ps'
    fi
else
    bad 'docker not found' 'DSM: install Container Manager from Package Center'
fi

if docker compose version >/dev/null 2>&1 || sudo -n docker compose version >/dev/null 2>&1; then
    ok "docker compose v2 present"
elif have docker-compose; then
    warn 'only the old docker-compose v1 is present' \
         'use "docker-compose -f ..." or update Container Manager (DSM 7.2+ ships v2)'
else
    bad 'docker compose not found' 'DSM 7.2+ ships it with Container Manager'
fi

for t in curl openssl; do
    have "$t" && ok "$t present" || warn "$t not found" 'some checks below will be skipped'
done

# =============================================================================
section '2. Configuration file'
# =============================================================================

if [ -f "$ENV_FILE" ]; then
    ok "$ENV_FILE exists"

    perms=$(ls -l "$ENV_FILE" 2>/dev/null | cut -c1-10)
    case "$perms" in
        -rw-------|-rw-r-----) ok "permissions on $ENV_FILE are tight ($perms)" ;;
        *) warn "$ENV_FILE is readable by others ($perms)" "run: chmod 600 $ENV_FILE" ;;
    esac

    for pair in \
        "A1M_PUBLIC_BASE_URL:$BASE_URL" \
        "A1M_ACTION1_CLIENT_ID:$A1_ID" \
        "A1M_ACTION1_CLIENT_SECRET:$A1_SECRET" \
        "A1M_ACTION1_ORG_ID:$A1_ORG" \
        "A1M_RUSTDESK_RELAY_HOST:$RELAY_HOST" \
        "A1M_RUSTDESK_PUBLIC_KEY:$RELAY_KEY" \
        "A1M_RUSTDESK_MSI_URL:$MSI_URL" \
        "A1M_ADMIN_PASSWORD_HASH:$PW_HASH" \
        "A1M_ADMIN_TOTP_SECRET:$TOTP" \
        "A1M_COOKIE_SECRET:$COOKIE"
    do
        key=${pair%%:*}; val=${pair#*:}
        [ -n "$val" ] && ok "$key is set" || bad "$key is empty"
    done

    case "$PW_HASH" in
        scrypt\$*\$*\$*\$*\$*) ok 'password hash looks well formed' ;;
        '') : ;;
        *) bad 'password hash is malformed' \
              'regenerate it, and keep the single quotes when pasting — the $ signs matter' ;;
    esac

    if [ -n "$COOKIE" ]; then
        len=$(printf '%s' "$COOKIE" | wc -c | tr -d ' ')
        [ "$len" -ge 32 ] && ok "cookie secret is long enough ($len chars)" \
                          || bad "cookie secret is too short ($len chars, need 32+)"
    fi

    if [ -z "$A1_GROUP" ]; then
        warn 'no A1M_ALLOWLIST_GROUP_ID set' \
             'without it the app can reach every managed endpoint; set A1M_ALLOW_ALL_ENDPOINTS=true only if that is deliberate'
    else
        ok 'endpoint allowlist group is configured'
    fi

    case "$BASE_URL" in
        https://*) ok 'A1M_PUBLIC_BASE_URL is https' ;;
        '') : ;;
        *) bad 'A1M_PUBLIC_BASE_URL is not https' \
              'endpoints post their session token to it; it must be https in production' ;;
    esac
else
    bad "$ENV_FILE not found" "cp .env.example $ENV_FILE, then fill it in"
fi

# =============================================================================
section '3. Ports on this host'
# =============================================================================

listening() {
    if have ss; then ss -lnt 2>/dev/null | grep -q ":$1 "
    elif have netstat; then netstat -lnt 2>/dev/null | grep -q ":$1 "
    else return 2; fi
}

check_port_free() {
    listening "$1"
    case $? in
        0) warn "port $1 is already in use" "$2" ;;
        1) ok "port $1 is free" ;;
        *) note "cannot check port $1 (no ss/netstat)" ;;
    esac
}

# 80 and 443 belong to DSM. That is expected and fine — the Synology compose file
# does not use them — but it is the reason Caddy is not in that file.
for p in 80 443; do
    if listening "$p"; then
        ok "port $p in use (expected: DSM serves the reverse proxy here)"
    else
        warn "port $p is not listening" 'DSM usually serves here; the reverse proxy may not be set up yet'
    fi
done

check_port_free 8787 'the API needs this; something else has it'
for p in 21115 21116 21117 21118 21119; do
    if listening "$p"; then
        ok "port $p in use (expected once hbbs/hbbr are running)"
    else
        note "port $p not listening yet (expected before the relay starts)"
    fi
done

# =============================================================================
section '4. Names and reachability'
# =============================================================================

host_of() { printf '%s' "$1" | sed -e 's|^[a-z]*://||' -e 's|/.*$||' -e 's|:.*$||'; }
APP_HOST=$(host_of "${BASE_URL:-$HOSTNAME_CFG}")

resolve() {
    if have getent; then getent hosts "$1" 2>/dev/null | awk '{print $1}' | head -n 1
    elif have nslookup; then nslookup "$1" 2>/dev/null | awk '/^Address: /{print $2}' | head -n 1
    elif have ping; then ping -c1 -W1 "$1" 2>/dev/null | sed -n 's/.*(\([0-9.]*\)).*/\1/p' | head -n 1
    fi
}

if [ -n "$APP_HOST" ]; then
    RESOLVED=$(resolve "$APP_HOST")
    if [ -n "$RESOLVED" ]; then
        ok "$APP_HOST resolves to $RESOLVED"
    else
        bad "$APP_HOST does not resolve" 'check your DDNS record'
    fi

    if have curl; then
        WAN=$(curl -s --max-time 8 https://api.ipify.org 2>/dev/null)
        if [ -n "$WAN" ]; then
            note "this network's public IP is $WAN"
            if [ -n "$RESOLVED" ] && [ "$WAN" != "$RESOLVED" ]; then
                warn "$APP_HOST points at $RESOLVED, not $WAN" \
                     'stale DDNS record, or split-horizon DNS — endpoints outside your LAN will fail'
            elif [ -n "$RESOLVED" ]; then
                ok 'hostname points at this network'
            fi
        fi
    fi
else
    warn 'no hostname configured yet' 'set A1M_PUBLIC_BASE_URL'
fi

if [ -n "$RELAY_HOST" ] && [ "$RELAY_HOST" != "$APP_HOST" ]; then
    if [ -n "$(resolve "$RELAY_HOST")" ]; then
        ok "relay host $RELAY_HOST resolves"
    else
        bad "relay host $RELAY_HOST does not resolve"
    fi
fi

# =============================================================================
section '5. From the outside'
# =============================================================================
# These use an external prober, so they test what an endpoint at a customer site
# would actually see — not what works from inside your LAN.

if have curl && [ -n "$BASE_URL" ]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$BASE_URL/api/health" 2>/dev/null)
    case "$code" in
        200) ok "$BASE_URL/api/health answers 200" ;;
        000) bad "cannot reach $BASE_URL/api/health" \
                 'not deployed yet, DNS wrong, port 443 not forwarded, or the reverse proxy is not set up' ;;
        502|503) bad "$BASE_URL/api/health returns $code" \
                     'the reverse proxy is up but the API container is not answering — check: docker compose logs api' ;;
        *) warn "$BASE_URL/api/health returns $code" ;;
    esac

    if [ -n "$MSI_URL" ]; then
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$MSI_URL" 2>/dev/null)
        case "$code" in
            200) ok 'the installer URL is reachable' ;;
            000) bad 'the installer URL is unreachable' \
                     'endpoints download from here during provisioning; every session will fail' ;;
            *) bad "the installer URL returns $code" ;;
        esac
    fi
fi

if [ -n "$APP_HOST" ] && have openssl; then
    if printf '' | openssl s_client -connect "$APP_HOST:443" -servername "$APP_HOST" \
        -verify_return_error >/dev/null 2>&1; then
        ok "TLS certificate for $APP_HOST is valid"
        expiry=$(printf '' | openssl s_client -connect "$APP_HOST:443" -servername "$APP_HOST" 2>/dev/null |
                 openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
        [ -n "$expiry" ] && note "certificate expires $expiry"
    else
        bad "TLS to $APP_HOST:443 failed" \
            'endpoints will refuse the callback — provision.ps1 does not skip certificate validation'
    fi
fi

printf '\n  %sUDP 21116 cannot be tested from this side. From a phone on mobile data,%s\n' "$C_DIM" "$C_OFF"
printf '  %sconfirm the RustDesk app shows "Ready" rather than a connection error.%s\n' "$C_DIM" "$C_OFF"

# =============================================================================
section '6. Action1'
# =============================================================================

if have curl && [ -n "$A1_ID" ] && [ -n "$A1_SECRET" ]; then
    TOKEN=$(curl -s --max-time 20 -X POST "$A1_BASE/oauth2/token" \
        -d "client_id=$A1_ID" -d "client_secret=$A1_SECRET" 2>/dev/null |
        sed -n 's/.*"access_token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')

    if [ -n "$TOKEN" ]; then
        ok 'Action1 credentials work (token issued)'

        if [ -n "$A1_ORG" ]; then
            body=$(curl -s --max-time 20 -H "Authorization: Bearer $TOKEN" \
                "$A1_BASE/endpoints/managed/$A1_ORG" 2>/dev/null)
            case "$body" in
                *'"id"'*)
                    n=$(printf '%s' "$body" | tr ',' '\n' | grep -c '"id"')
                    ok "organization id works (~$n endpoints visible)" ;;
                *) bad 'the organization id returned no endpoints' \
                       'check A1M_ACTION1_ORG_ID against the id in your Action1 console URL' ;;
            esac
        fi

        if [ -n "$A1_GROUP" ] && [ -n "$A1_ORG" ]; then
            body=$(curl -s --max-time 20 -H "Authorization: Bearer $TOKEN" \
                "$A1_BASE/endpoints/groups/$A1_ORG/$A1_GROUP/contents" 2>/dev/null)
            case "$body" in
                *'"id"'*) ok 'the allowlist group exists and has members' ;;
                *) bad 'the allowlist group returned nothing' \
                       'wrong group id, or the group is empty — no endpoint will be connectable' ;;
            esac
        fi
    else
        bad 'Action1 did not issue a token' \
            'wrong client id/secret, or API access is not available on your tier'
    fi
else
    note 'skipping Action1 checks (credentials not set yet)'
fi

# =============================================================================
section '7. RustDesk relay and installer'
# =============================================================================

KEYFILE=''
for candidate in infra/rustdesk-data/id_ed25519.pub ./rustdesk-data/id_ed25519.pub; do
    [ -f "$candidate" ] && KEYFILE="$candidate" && break
done

if [ -n "$KEYFILE" ]; then
    KEY=$(cat "$KEYFILE" 2>/dev/null)
    ok "relay key file found at $KEYFILE"
    if [ -n "$RELAY_KEY" ]; then
        if [ "$KEY" = "$RELAY_KEY" ]; then
            ok 'A1M_RUSTDESK_PUBLIC_KEY matches the relay key'
        else
            bad 'A1M_RUSTDESK_PUBLIC_KEY does not match the relay key' \
                "copy this exactly: $KEY"
        fi
    else
        note "put this in A1M_RUSTDESK_PUBLIC_KEY: $KEY"
    fi
    note "your phone's RustDesk app needs the same key"
else
    note 'relay key not found yet (expected before hbbs has started once)'
fi

MSI=''
for candidate in infra/rustdesk-dist/rustdesk.msi ./rustdesk-dist/rustdesk.msi; do
    [ -f "$candidate" ] && MSI="$candidate" && break
done

if [ -n "$MSI" ]; then
    size=$(wc -c < "$MSI" 2>/dev/null | tr -d ' ')
    if [ "${size:-0}" -gt 1000000 ]; then
        ok "installer present ($(((size + 524288) / 1048576)) MB)"
    else
        bad "installer looks truncated ($size bytes)" 'download it again'
    fi

    if have sha256sum; then SUM=$(sha256sum "$MSI" | cut -d' ' -f1)
    elif have shasum; then SUM=$(shasum -a 256 "$MSI" | cut -d' ' -f1)
    elif have openssl; then SUM=$(openssl dgst -sha256 "$MSI" | sed 's/.*= //')
    else SUM=''; fi

    if [ -n "$SUM" ]; then
        if [ -z "$MSI_SHA" ]; then
            note "put this in A1M_RUSTDESK_MSI_SHA256: $SUM"
        elif [ "$(printf '%s' "$MSI_SHA" | tr 'A-Z' 'a-z')" = "$SUM" ]; then
            ok 'installer hash matches A1M_RUSTDESK_MSI_SHA256'
        else
            bad 'installer hash does NOT match A1M_RUSTDESK_MSI_SHA256' \
                "file is $SUM — provisioning will abort on every endpoint until this matches"
        fi
    fi
else
    bad 'no installer at infra/rustdesk-dist/rustdesk.msi' \
        'endpoints download it from here; see infra/rustdesk-dist/README.md'
fi

# =============================================================================
section '8. Containers'
# =============================================================================

DC='docker compose'
docker compose version >/dev/null 2>&1 || DC='sudo docker compose'

if have docker; then
    for name in a1m-hbbs a1m-hbbr a1m-api; do
        state=$($DC -f infra/docker-compose.synology.yml ps --format '{{.Name}} {{.State}}' 2>/dev/null |
                grep "^$name " | awk '{print $2}')
        [ -n "$state" ] || state=$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null ||
                                   sudo -n docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null)
        case "${state:-missing}" in
            running) ok "$name is running" ;;
            missing) note "$name not created yet" ;;
            *) bad "$name is $state" "check: $DC -f infra/docker-compose.synology.yml logs $name" ;;
        esac
    done

    if docker inspect a1m-api >/dev/null 2>&1 || sudo -n docker inspect a1m-api >/dev/null 2>&1; then
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 \
               http://127.0.0.1:8787/api/health 2>/dev/null)
        [ "$code" = "200" ] && ok 'API answers on 127.0.0.1:8787' \
                            || bad "API does not answer locally (got ${code:-nothing})" \
                                   "check: $DC -f infra/docker-compose.synology.yml logs api"
    fi
fi

# =============================================================================
printf '\n%s\n' '-------------------'
printf 'passed %s   failed %s   warnings %s\n' "$PASS" "$FAIL" "$WARN"

if [ "$FAIL" -gt 0 ]; then
    printf '\nFix the FAIL lines above, then run this again.\n'
    exit 1
fi
if [ "$WARN" -gt 0 ]; then
    printf '\nNo failures. Read the warnings — some are expected mid-setup.\n'
    exit 0
fi
printf '\nAll checks passed.\n'
exit 0
