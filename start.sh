#!/usr/bin/env bash

# Make sure pwd is the directory of the script
cd "$(dirname "$0")"

if ! command -v npm &> /dev/null
then
    echo -e "\033[0;31mnpm could not be found in PATH. If the startup fails, please install Node.js from https://nodejs.org/\033[0m"
fi

export NODE_ENV=production

# Enable Node.js built-in V8 bytecode compile cache (Node 22.8+, safely ignored on older versions)
# to significantly speed up repeated startups on Android/Termux and low-power devices.
if [ -z "${NODE_COMPILE_CACHE:-}" ] && [ -d "$PWD/data" ] && [ -w "$PWD/data" ]; then
    export NODE_COMPILE_CACHE="$PWD/data/_node_compile_cache"
fi

# Skip redundant `npm install` when node_modules already matches package.json + package-lock.json.
# Pass --force-install or set ST_FORCE_NPM_INSTALL=1 to force running npm install.
FORCE_INSTALL="${ST_FORCE_NPM_INSTALL:-0}"
SERVER_ARGS=()
for arg in "$@"; do
    if [ "$arg" = "--force-install" ]; then
        FORCE_INSTALL=1
    else
        SERVER_ARGS+=("$arg")
    fi
done

NPM_STAMP_FILE="node_modules/.st-npm-install.sha256"
compute_deps_hash() {
    if command -v sha256sum &> /dev/null; then
        cat package.json package-lock.json 2>/dev/null | sha256sum | awk '{print $1}'
    elif command -v shasum &> /dev/null; then
        cat package.json package-lock.json 2>/dev/null | shasum -a 256 | awk '{print $1}'
    else
        node -e 'const fs=require("fs"),c=require("crypto"),h=c.createHash("sha256");for(const f of ["package.json","package-lock.json"])if(fs.existsSync(f))h.update(fs.readFileSync(f));console.log(h.digest("hex"))'
    fi
}

DEPS_HASH="$(compute_deps_hash)"
INSTALLED_HASH=""
if [ -f "$NPM_STAMP_FILE" ]; then
    INSTALLED_HASH="$(cat "$NPM_STAMP_FILE" 2>/dev/null || true)"
fi

if [ "$FORCE_INSTALL" = "1" ] || [ ! -d "node_modules" ] || [ -z "$DEPS_HASH" ] || [ "$DEPS_HASH" != "$INSTALLED_HASH" ]; then
    echo "Installing Node Modules..."
    if npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts; then
        mkdir -p node_modules
        printf '%s' "$DEPS_HASH" > "$NPM_STAMP_FILE"
    fi
else
    echo "Node Modules are up to date (skipped npm install)."
fi

echo "Entering SillyTavern..."
exec node "server.js" ${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"}
