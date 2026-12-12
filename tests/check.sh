#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
repo=$PWD
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

bash -n install.sh
python3 - <<'PY'
import json, re
from pathlib import Path

manifest = json.loads(Path('package.json').read_text())
assert manifest['pi'] == {'skills': ['./skills'], 'prompts': ['./prompts'], 'extensions': ['./extensions/tool-modes']}
assert 'dependencies' not in manifest
assert manifest['peerDependencies'] == {'@earendil-works/pi-coding-agent': '*', 'typebox': '*'}
assert Path('extensions/tool-modes/index.ts').is_file()
assert not Path('agents').exists()
automatic = set()
for path in Path('skills').glob('*/SKILL.md'):
    frontmatter = path.read_text().split('---\n', 2)[1]
    assert f'name: {path.parent.name}\n' in frontmatter, path
    policy = path.parent / 'agents/openai.yaml'
    if 'disable-model-invocation: true\n' in frontmatter:
        assert policy.read_text() == 'policy:\n  allow_implicit_invocation: false\n', path
    else:
        assert not policy.exists(), path
        automatic.add(path.parent.name)
assert automatic == {'diagnosing-bugs', 'tdd', 'codebase-design'}, automatic
for path in [Path('README.md'), Path('THIRD-PARTY.md'), *Path('skills').rglob('*.md'), *Path('domains').rglob('*.md')]:
    body = path.read_text()
    assert not re.search(r'GLOSSARY(?:-MAP)?\.md', body), path
    for link in re.findall(r'\]\(([^):#]+)\)', body):
        assert (path.parent / link).is_file(), (path, link)
PY

mkdir -- "$scratch/home"
for host in codex claude agents pi; do
    target="$scratch/$host with spaces"
    mkdir -- "$target"
    HOME="$scratch/home" bash install.sh "$host" "$target"
    HOME="$scratch/home" bash install.sh "$host" "$target"
    case $host in
        pi) instr="$scratch/home/.pi/agent/AGENTS.md" ;;
        codex) instr="$scratch/home/.codex/AGENTS.md" ;;
        claude) instr="$scratch/home/.claude/CLAUDE.md" ;;
        agents) instr="$scratch/home/.agents/AGENTS.md" ;;
    esac
    test "$(readlink -- "$instr")" = "$repo/PROMPT.md"
    test ! -e "$target/AGENTS.md"
    if [[ $host != pi ]]; then
        skills="$target/.agents/skills"
        [[ $host != claude ]] || skills="$target/.claude/skills"
        for skill in "$repo"/skills/*; do
            test "$(readlink -- "$skills/${skill##*/}")" = "$skill"
        done
        test "$(readlink -- "$(dirname -- "$skills")/domains")" = "$repo/domains"
        test -f "$skills/implement/../review-loop/SKILL.md"
        test -f "$skills/implement/../pr/SKILL.md"
    fi
    for prompt in "$repo"/prompts/*.md; do
        name=${prompt##*/}
        case "$host" in
            codex)
                wrapper="$skills/${name%.md}"
                grep -Fq -- "$prompt" "$wrapper/SKILL.md"
                grep -Fxq '  allow_implicit_invocation: false' "$wrapper/agents/openai.yaml"
                grep -Fxq 'disable-model-invocation: true' "$wrapper/SKILL.md"
                ;;
            claude) cmp -- "$prompt" "$target/.claude/commands/$name" ;;
        esac
    done
done

mkdir -p -- "$scratch/collision/.agents/skills/tdd"
printf '%s\n' 'existing skill' > "$scratch/collision/.agents/skills/tdd/SKILL.md"
if HOME="$scratch/home" bash install.sh codex "$scratch/collision"; then
    echo 'Installer unexpectedly accepted a conflict' >&2
    exit 1
fi
grep -Fxq 'existing skill' "$scratch/collision/.agents/skills/tdd/SKILL.md"
test ! -e "$scratch/collision/.agents/skills/diagnosing-bugs"
home2="$scratch/home2"
mkdir -p -- "$home2/.pi/agent"
printf '%s\n' 'existing agreement' > "$home2/.pi/agent/AGENTS.md"
mkdir -- "$scratch/pi-conflict"
if HOME="$home2" bash install.sh pi "$scratch/pi-conflict"; then
    echo 'Installer unexpectedly accepted a conflict' >&2
    exit 1
fi
grep -Fxq 'existing agreement' "$home2/.pi/agent/AGENTS.md"
echo 'Catalog, links, idempotency, and collision checks passed.' 
