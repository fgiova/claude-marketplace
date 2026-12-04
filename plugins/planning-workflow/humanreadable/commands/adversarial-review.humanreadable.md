---
description: Adversarial code review - find, refute, judge findings across parallel agents, then apply fixes selectively
argument-hint: "[branch] (empty = working + staged changes)"
allowed-tools: Read(*), Write(*), Edit(*), Glob(*), Grep(*), Bash(*), AskUserQuestion(*), Task(*)
---

## Adversarial Code Review

You orchestrate an adversarial code review. Findings must survive a refutation and a judgment before they reach the user. False positives get killed on the way.

### Input

Optional branch: `$ARGUMENTS`

### Step 1 - Resolve the target diff

Determine the base branch: use `main` if `git rev-parse --verify main` succeeds, else `master`.

- **No `$ARGUMENTS`** → review **working + staged** changes: `git diff HEAD`. Allowed on any branch, including main/master.
- **`$ARGUMENTS` is a branch** (verify with `git rev-parse --verify "$ARGUMENTS"`) → review the branch's commits: `git diff <base>...<ARGUMENTS>`.
  - If `$ARGUMENTS` equals the base branch → stop: "Niente da revisionare: il branch coincide con la base."
- **Guard**: if branch mode resolves to `main`/`master` (for example the current branch is main and it was passed explicitly) → stop and tell the user to pass a feature branch, or to run with no argument to review working/staged changes.

The range is `HEAD` with no `$ARGUMENTS` (untracked files included: the script adds them in Step 2; never run `git add -N`), or `<base>...<ARGUMENTS>` for a branch. If the diff is empty and, with no argument, there is no untracked file either (`git ls-files --others --exclude-standard`), tell the user there is nothing to review and stop.

### Step 2 - Context and project rules (script)

Run `mktemp -d` once, and write the path it prints literally wherever this command says `<WORK>` (shell variables do not survive from one Bash call to the next). Then run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review-rules.mjs" context <WORK> <range>
```

The script writes `<WORK>/context.json`, `<WORK>/diff.patch` (the whole diff except lockfiles; with the `HEAD` range it adds the untracked files as new files) and, when lockfiles changed, `<WORK>/lockfiles.patch`. The JSON gives:
- `root`, `diff` and `lockfiles` (paths; `lockfiles` is null when there are none);
- `files`: each with the ranges of lines it adds, and `untracked: true` or `lockfile: true` when that applies;
- `agents`: an object `{path, imports}` (`AGENTS.md`, or `CLAUDE.md` when there is none, and the files it imports with `@`), or null;
- `stack_skills`: `[{name, path}]` from the ``Stack skill:`` or ``Skill di stack:`` line, where `path` is the skill's `SKILL.md` (null when it is not installed locally);
- `rules`: the `.claude/rules/*.md` files whose `paths:` match a changed file, each with `applies_to`;
- `warnings`.

Trust it: never match globs, compute added lines or build the diff yourself.

If the script fails (no `node` 20 or later, or a non-zero exit), do it by hand: write the diff of the range to `<WORK>/diff.patch` (lockfiles apart), adding the untracked files with no argument (the whole file counts as added lines); take the added lines from the same range with `-U0`; take as rules the `.claude/rules/*.md` files whose `paths:` match a changed file (`**` matches any depth, `*` matches inside one path segment, `{a,b}` matches alternatives; a file without `paths:` applies to every file). Add the header warning "project rules matched by the model, not by the script".

If `agents`, `stack_skills` and `rules` are all empty, skip the rules finder and say "no project rules found" in the report header.

### Step 3 - Find (parallel)

Launch in parallel:
- five `reviewer-agent` sub-agents, one per dimension: `correctness`, `security`, `performance`, `design`, `tests`;
- one more with `DIMENSION: rules` when Step 2 found any source.

Each agent's prompt contains:
```
ROLE: finder
DIMENSION: <dimension>
DIFF: <WORK>/diff.patch  (lockfiles: <WORK>/lockfiles.patch, read only when relevant)
CONTEXT: <WORK>/context.json
```

Each finder returns `findings`, `questions` and, for the rules dimension, `checked`. A result that is missing or not structured (the agent died or timed out) is a **gap**, never a clean result: relaunch the agent once, and if it fails again, add a header warning that names the dimension.

Collect all findings into one list and assign stable ids (`SEC-1`, `BUG-2`, `RULE-1`, ...).

**Merge duplicates** before the refute step: findings on the same file, on overlapping or nearby lines (within about 5), with the same root cause are one finding. The survivor is the rules finding when its `source` applies to the file, otherwise the one with the highest severity, and on a tie the lowest id. List the absorbed ids in `merged`. An id is only a label: the survivor keeps it even if the judge later changes its dimension. Do the same for the `questions`: one per meaning. Questions skip the refute and judge steps.

If no dimension produced findings or questions, report a clean bill and stop.

### Step 4 - Refute (parallel)

For **each** finding, launch a `reviewer-agent` in parallel with:
```
ROLE: refuter
<the finding, verbatim>
DIFF: <WORK>/diff.patch
CONTEXT: <WORK>/context.json
```

Pair every finding with its refutation. If a refutation is missing, relaunch once; if it is still missing, the judge gets "no refutation".

### Step 5 - Judge (parallel)

For **each** finding+refutation pair, launch a `reviewer-agent` in parallel with:
```
ROLE: judge
FINDING: <the finding>
REFUTATION: <the refutation>
DIFF: <WORK>/diff.patch
CONTEXT: <WORK>/context.json
```

If a verdict is missing, relaunch once; if it is still missing, treat it as `uncertain`. Partition the results by verdict and final `kind`:
- `confirmed` with `kind: diff` → survives to the report and to the fix choice
- `confirmed` with `kind: preexisting` → a pre-existing bug: reported only, **never auto-fixed**, not offered in Step 7
- `rejected` → dropped (keep the count)
- `uncertain` → reported in a separate section, **never auto-fixed**

Use the judge's corrected `file`, `line`, `source` and `dimension`.

**Mechanical checks** on every `confirmed` finding (both kinds): write them as a JSON array (`id`, `kind`, `file`, `line`, `dimension`, `source`) to `<WORK>/confirmed.json`, then run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review-rules.mjs" check <WORK>/context.json <WORK>/confirmed.json
```

It returns `kept` and `discarded` (each with a `reason`). A finding is discarded when a `diff` finding is not on a line the diff adds, when the cited rule file is not among the project rules, when the file is outside the rule's `paths:`, or when the cited rule text is not in the file. Citations of a skill pass through. Only `kept` findings go on; `discarded` ones go to the report. If the script is unavailable, skip this check and add a header warning.

### Step 6 - Report

Present to the user:
- **Header warnings**: gaps from Steps 3-5, the context `warnings`, "no project rules found", and any script fallback.
- **Confirmed findings**, grouped by severity (critical → low). For each: id, `file:line`, claim, source (for rules findings), suggested fix, final severity.
- **Pre-existing bugs**: id, `file:line`, claim, and why the diff did not cause it.
- **Uncertain findings** in a separate section (flagged, not auto-actionable).
- **Questions for the author**: the `questions` from Step 3.
- **Rules checked**: the rules finder's `checked` list.
- **Discarded by mechanical checks**: id, claim and reason.
- A one-line tally: `N confirmed, P pre-existing, M uncertain, K rejected, D discarded by checks (of T total found)`.

If every section is empty, say the diff passed the adversarial review and stop.

### Step 7 - Selective fix decision

Use `AskUserQuestion` (multiSelect) to list each **confirmed `diff`** finding by id and short claim. The user picks which ones to fix. Include a **"Nessuno"** option. Uncertain findings and pre-existing bugs are not offered here.

### Step 8 - Challenge before executing

Before applying anything, show the user the exact set of selected fixes and ask (`AskUserQuestion`): **Applica** / **Contesta un fix** / **Annulla**.

- **Contesta**: the user names a fix and gives a counter-argument. Re-run a `reviewer-agent` (`ROLE: judge`) on that finding, with the user's challenge as new evidence. If the verdict flips to `rejected`, drop that fix; otherwise keep it. Return to this step.
- **Annulla**: skip all fixes and end with the report.
- **Applica**: proceed to Step 9 with the confirmed selection.

### Step 9 - Apply fixes

For each selected fix, launch a `@task-executor-agent` sub-agent (in parallel when the fixes touch different files; sequentially when they touch the same file). Pass as the task the finding's `file:line`, claim and `suggested_fix`, plus: "After the change, run the project's tests that cover the touched files (the narrowest command available). Report `status: done | partial | failed`, what changed, the test result, and, for partial or failed, what remains and why."

Collect the results and present a final summary: the status of each fix, the files changed and the test results. For a `partial` or `failed` fix, show what remains and ask the user (`AskUserQuestion`): accept it as is, retry with their guidance, or revert that fix. Never retry automatically. Delete `<WORK>`.

### Rules

- Never present a finding that has not passed refute + judge.
- Never auto-fix `uncertain` findings or `preexisting` bugs.
- Questions are not findings: they are listed, never refuted, judged or fixed.
- A gap never counts as clean: relaunch once, then warn.
- Glob matching, added lines and citation checks are done by the script, never by you - except in the fallback, which the header flags.
- Never paste the diff into an agent's prompt: pass the path `<WORK>/diff.patch`.
- All find/refute/judge agents are analysis-only (`reviewer-agent`); only the fix step (`task-executor-agent`) may modify files.
- Run each phase's agents in parallel - that is the point of the workflow.
- Keep finding ids stable across all phases so the user can track them; show merged ids next to the finding that absorbed them.
