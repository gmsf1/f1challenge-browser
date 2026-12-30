#!/bin/sh
# Copy the page and the wasm build into cloud/site/public (what `cf deploy` uploads). Run build_web.sh first.
set -e
cd "$(dirname "$0")/.."
out=cloud/site/public
rm -rf "$out" && mkdir -p "$out/build"
cp web/manifest.webmanifest web/race-192.png web/race-512.png "$out/"
cp web/index.html web/loader.js web/touch.js web/netplay.js web/audio-worklet.js "$out/"
cp cloud/site/node_modules/@zip.js/zip.js/dist/zip.min.js "$out/"
cp cloud/site/node_modules/@zip.js/zip.js/LICENSE "$out/zip-LICENSE.txt"
cp web/sevenzip.mjs cloud/site/node_modules/7z-wasm/7zz.es6.js cloud/site/node_modules/7z-wasm/7zz.wasm "$out/"
cp cloud/site/node_modules/7z-wasm/License.txt "$out/7z-LICENSE.txt"
cp cloud/site/node_modules/7z-wasm/unRarLicense.txt "$out/"
cp build_web/www/recomp.js build_web/www/recomp.wasm "$out/build/"
cp web/grid.mjs "$out/"
mkdir "$out/grid"
if [ -n "$GRID_PATCHES" ]; then
    cp "$GRID_PATCHES"/index.json "$GRID_PATCHES"/*.bin "$out/grid/"
else
    printf '{}\n' > "$out/grid/index.json"
fi
# SharedArrayBuffer (wasm threads) needs a cross-origin isolated page
printf '/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: same-origin\n' > "$out/_headers"
