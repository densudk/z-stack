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
assert manifest['pi'] == {'skills': ['./skills'], 'prompts': ['./prompts'], 'extensions': ['./extensions/bash-only']}
assert not {'dependencies', 'peerDependencies'} & manifest.keys()
# The bash-only beta ships as a package extension; its modules must all be present.
bash_only = Path('extensions/bash-only')
for module in ['index.ts', 'tool.ts', 'jobs.ts', 'mcp.ts', 'shapes.ts', 'records.ts']:
    assert (bash_only / module).is_file(), module
assert not Path('agents').exists()
# Issue #4 criterion 3: the session variables are named in the tool guidance, so the model
# knows they exist. `tool.ts` imports Pi types, so this is checked statically.
tool = (bash_only / 'tool.ts').read_text()
for name in ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL']:
    assert name in tool, f'{name} is not surfaced in the tool guidance'
# jobs.ts, shapes.ts and records.ts stay Pi-free so the tests import them under `node --test`.
for module in ['jobs.ts', 'shapes.ts', 'records.ts']:
    assert '@earendil-works' not in (bash_only / module).read_text(), module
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
for path in [Path('README.md'), Path('THIRD-PARTY.md'), *Path('skills').rglob('*.md')]:
    body = path.read_text()
    assert not re.search(r'GLOSSARY(?:-MAP)?\.md', body), path
    for link in re.findall(r'\]\(([^):#]+)\)', body):
        assert (path.parent / link).is_file(), (path, link)
PY

# Deterministic suites (SC8): run them here so SC1-SC3 regressions fail this command.
node --test tests/jobs/jobs.test.ts tests/mcp/mcp.test.ts tests/jobs/records.test.ts

for host in codex claude agents; do
    target="$scratch/$host with spaces"
    mkdir -- "$target"
    bash install.sh "$host" "$target"
    bash install.sh "$host" "$target"
    skills="$target/.agents/skills"
    [[ $host != claude ]] || skills="$target/.claude/skills"
    for skill in "$repo"/skills/*; do
        test "$(readlink -- "$skills/${skill##*/}")" = "$skill"
    done
    test -f "$skills/full-send/../review-loop/SKILL.md"
    test -f "$skills/full-send/../pr/SKILL.md"
    test ! -e "$target/AGENTS.md"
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
if bash install.sh codex "$scratch/collision"; then
    echo 'Installer unexpectedly accepted a conflict' >&2
    exit 1
fi
grep -Fxq 'existing skill' "$scratch/collision/.agents/skills/tdd/SKILL.md"
test ! -e "$scratch/collision/.agents/skills/diagnosing-bugs"
echo 'Catalog, links, idempotency, collision, and deterministic-suite checks passed.'
