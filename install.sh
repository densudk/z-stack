#!/usr/bin/env bash
# Install local links. Keep this checkout at the same path.
set -euo pipefail

case ${1:-} in codex|claude|agents) host=$1;; *)
    echo "Usage: bash install.sh {codex|claude|agents} [project-directory]" >&2
    exit 2
esac
repo=$(cd -- "$(dirname -- "$0")" && pwd -P)
target=$(cd -- "${2:-.}" && pwd -P)
skill_dir="$target/.agents/skills"
[[ $host != claude ]] || skill_dir="$target/.claude/skills"

from=() to=()
for skill in "$repo"/skills/*; do
    from+=("$skill")
    to+=("$skill_dir/${skill##*/}")
done
if [[ $host == claude ]]; then
    for prompt in "$repo"/prompts/*.md; do
        from+=("$prompt")
        to+=("$target/.claude/commands/${prompt##*/}")
    done
fi

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
policy=$'policy:\n  allow_implicit_invocation: false'
if [[ $host == codex ]]; then
    for prompt in "$repo"/prompts/*.md; do
        name=${prompt##*/}
        name=${name%.md}
        mkdir -p -- "$scratch/$name/agents"
        {
            printf '%s\n' '---' "name: $name"
            grep -m1 '^description: ' "$prompt"
            printf '%s\n' 'disable-model-invocation: true'
            printf '%s\n\n' '---'
            printf 'Read and follow the prompt in `%s`.\n' "$prompt"
        } > "$scratch/$name/SKILL.md"
        printf '%s\n' "$policy" > "$scratch/$name/agents/openai.yaml"
    done
fi

conflict() { printf 'Refusing to overwrite %s\n' "$1" >&2; exit 1; }
for i in "${!to[@]}"; do
    dest=${to[i]}
    if [[ -e $dest || -L $dest ]]; then
        [[ -L $dest && $(readlink -- "$dest") == "${from[i]}" ]] || conflict "$dest"
    fi
done
if [[ $host == codex ]]; then
    for wrapper in "$scratch"/*; do
        dest="$skill_dir/${wrapper##*/}"
        if [[ -e $dest || -L $dest ]]; then
            [[ -d $dest && ! -L $dest ]] && diff -qr -- "$wrapper" "$dest" >/dev/null || conflict "$dest"
        fi
    done
fi

for i in "${!to[@]}"; do
    dest=${to[i]}
    mkdir -p -- "$(dirname -- "$dest")"
    [[ -L $dest ]] || ln -s -- "${from[i]}" "$dest"
done
if [[ $host == codex ]]; then
    for wrapper in "$scratch"/*; do
        dest="$skill_dir/${wrapper##*/}"
        [[ -e $dest ]] || cp -r -- "$wrapper" "$dest"
    done
fi
printf 'Installed z-stack for %s in %s\n' "$host" "$target"
