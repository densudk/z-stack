#!/usr/bin/env bash
# Pi loads package resources directly. Only the global agreement needs a link.
set -euo pipefail
if [[ $# != 1 || $1 != pi ]]; then
    echo 'Usage: bash install.sh pi' >&2
    exit 2
fi
src=$(cd -- "$(dirname -- "$0")" && pwd -P)/PROMPT.md
dest="$HOME/.pi/agent/AGENTS.md"
if [[ -L $dest && $(readlink -- "$dest") == "$src" ]]; then exit 0; fi
if [[ -e $dest || -L $dest ]]; then
    echo "Refusing to overwrite $dest" >&2
    exit 1
fi
mkdir -p -- "$(dirname -- "$dest")"
ln -s -- "$src" "$dest"
