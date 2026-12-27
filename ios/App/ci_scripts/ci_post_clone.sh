#!/usr/bin/env bash
# Xcode Cloud post-clone hook. Capacitor generates ios/App/App/capacitor.config.json,
# ios/App/App/config.xml, and ios/App/App/public during `npx cap sync ios`; those
# paths are gitignored, so the Archive action fails unless this script recreates them.
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH}"
export HOMEBREW_NO_AUTO_UPDATE="${HOMEBREW_NO_AUTO_UPDATE:-1}"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "error: Node.js is missing and Homebrew is not available to install it." >&2
    exit 1
  fi
  echo "==> Installing Node.js with Homebrew"
  HOMEBREW_NO_AUTO_UPDATE=1 brew install node
  hash -r 2>/dev/null || true
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "error: node and npm must be on PATH after setup." >&2
  exit 1
fi

echo "==> Using node $(node --version) and npm $(npm --version)"

cd "${CI_PRIMARY_REPOSITORY_PATH:-$(git rev-parse --show-toplevel)}"
echo "==> Repository root: $(pwd)"

echo "==> Installing JavaScript dependencies"
npm ci

# capacitor.config.ts sets webDir to "out" and loads the live site via server.url.
# Next.js is not a static export, so `npm run build` does not create `out/`.
# cap sync still needs that directory to exist before it copies assets into iOS.
WEB_DIR="out"
if [ -f capacitor.config.ts ]; then
  parsed_web_dir="$(sed -n "s/.*webDir:[[:space:]]*['\"]\\([^'\"]*\\)['\"].*/\\1/p" capacitor.config.ts | head -n 1)"
  if [ -n "${parsed_web_dir}" ]; then
    WEB_DIR="${parsed_web_dir}"
  fi
elif [ -f capacitor.config.json ]; then
  parsed_web_dir="$(sed -n "s/.*\"webDir\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" capacitor.config.json | head -n 1)"
  if [ -n "${parsed_web_dir}" ]; then
    WEB_DIR="${parsed_web_dir}"
  fi
fi

if [ ! -d "${WEB_DIR}" ]; then
  echo "==> Creating missing Capacitor webDir '${WEB_DIR}'"
  mkdir -p "${WEB_DIR}"
fi

if [ ! -f "${WEB_DIR}/index.html" ]; then
  echo "==> Writing placeholder ${WEB_DIR}/index.html (app loads server.url at runtime)"
  cat > "${WEB_DIR}/index.html" <<'EOF'
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>The XI</title>
  </head>
  <body>
    <p>Loading The XI…</p>
  </body>
</html>
EOF
fi

echo "==> Syncing Capacitor iOS project"
npx cap sync ios

require_file() {
  if [ ! -e "$1" ]; then
    echo "error: expected '$1' after cap sync ios" >&2
    exit 1
  fi
}

require_file "ios/App/App/capacitor.config.json"
require_file "ios/App/App/config.xml"
require_file "ios/App/App/public"

if [ -f ios/App/Podfile ]; then
  echo "==> CocoaPods Podfile found; installing pods"
  if ! command -v pod >/dev/null 2>&1; then
    if ! command -v brew >/dev/null 2>&1; then
      echo "error: CocoaPods is missing and Homebrew is not available to install it." >&2
      exit 1
    fi
    HOMEBREW_NO_AUTO_UPDATE=1 brew install cocoapods
    hash -r 2>/dev/null || true
  fi
  if ! command -v pod >/dev/null 2>&1; then
    echo "error: pod must be on PATH after setup." >&2
    exit 1
  fi
  (
    cd ios/App
    pod install
  )
else
  echo "==> No ios/App/Podfile; this project uses Swift Package Manager"
fi

echo "==> Capacitor iOS assets are ready for xcodebuild"
ls -la ios/App/App/capacitor.config.json ios/App/App/config.xml
ls -la ios/App/App/public
