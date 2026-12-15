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
for kind, required in [('skills', './skills'), ('prompts', './prompts'), ('extensions', './extensions/tool-modes')]:
    assert required in manifest['pi'][kind], kind
for dep in ('@earendil-works/pi-coding-agent', 'typebox'):
    assert manifest['peerDependencies'][dep] == '*', dep
assert Path('extensions/tool-modes/index.ts').is_file()
assert not Path('agents').exists()
guided = {'spec', 'implement', 'audit', 'research', 'teach', 'pr'}
automatic = {'diagnosing-bugs', 'tdd', 'codebase-design', 'z-stack'}
for path in Path('skills').glob('*/SKILL.md'):
    frontmatter = path.read_text().split('---\n', 2)[1]
    name = next(line[5:].strip() for line in frontmatter.splitlines() if line.startswith('name:'))
    assert name.strip("\"'") == path.parent.name, path
    if path.parent.name in guided:
        guided.remove(path.parent.name)
        assert 'disable-model-invocation: true' in frontmatter, path
        assert f'../../domains/<domain>/{path.parent.name}.md' in path.read_text(), path
    if path.parent.name in automatic:
        automatic.remove(path.parent.name)
        assert 'disable-model-invocation: true' not in frontmatter, path
assert not guided and not automatic, (guided, automatic)
assert Path('domains/web/pr.md').is_file()
assert Path('domains/codebase/teach.md').is_file()
for path in [Path('docs/migrate.md'), Path('README.md'), Path('THIRD-PARTY.md'), Path('AGENTS.md'), *Path('skills').rglob('*.md'), *Path('domains').rglob('*.md')]:
    body = path.read_text()
    assert not re.search(r'GLOSSARY(?:-MAP)?\.md', body), path
    for link in re.findall(r'\]\(([^):#]+)\)', body):
        assert (path.parent / link).is_file(), (path, link)
PY

home="$scratch/home with spaces"
instr="$home/.pi/agent/AGENTS.md"
HOME="$home" bash install.sh pi
HOME="$home" bash install.sh pi
test "$(readlink -- "$instr")" = "$repo/PROMPT.md"
test ! -e "$home/.pi/agent/skills"
rm -- "$instr"
ln -s -- "$scratch/missing" "$instr"
if HOME="$home" bash install.sh pi; then exit 1; fi
test "$(readlink -- "$instr")" = "$scratch/missing"
rm -- "$instr"
printf '%s\n' 'existing agreement' > "$instr"
if HOME="$home" bash install.sh pi; then exit 1; fi
grep -Fxq 'existing agreement' "$instr"
echo 'Catalog, domain routing, links, idempotency, and collision checks passed.'
