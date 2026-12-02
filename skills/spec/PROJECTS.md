# GitHub Project status

Use the repository's configured Project if it names one. Otherwise, inspect the issue's Project items and the repository's linked Projects. Use a single unambiguous Project; don't pick between boards. Don't create a board or change its fields or rules.

- **Spec published:** add the issue if missing. Let the board choose the initial status.
- **Work starts:** set **In Progress**, whether work came through full-send or directly from the issue.
- **PR ready for review:** set **In Review**. Link the issue from the PR, using a closing reference when the PR completes it.
- **Change landed:** set **Done** only after confirming the merge or the authorized direct push completed the issue. If board automation handles this, verify instead of duplicating its work.

Resolve the field, item, and option IDs from the actual board. With GitHub CLI, use `gh issue view --json projectItems`, `gh project item-add` if needed, `gh project field-list`, and `gh project item-edit`. Skip a write if the status already matches. Report a failed update and the cause (such as permissions, ambiguous board, or missing status); never claim it succeeded.
