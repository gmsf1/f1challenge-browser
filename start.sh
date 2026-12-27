#!/bin/sh
set -eu
cd "$(dirname "$0")"

if [ ! -s build_web/www/recomp.js ] || [ ! -s build_web/www/recomp.wasm ]; then
    echo 'Browser build missing. See the build instructions in README.md.' >&2
    exit 1
fi

if [ -d work/remastered/SeasonData/Vehicles ]; then
    exec python3 web/serve.py --game work/remastered --port 8009 --open
fi
exec python3 web/serve.py --game '' --open
