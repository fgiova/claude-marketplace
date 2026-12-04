---
description: Adversarial code review - find, refute, judge findings across parallel agents, then apply fixes selectively
argument-hint: "[branch] (empty = working + staged changes)"
allowed-tools: Read(*), Write(*), Edit(*), Glob(*), Grep(*), Bash(*), AskUserQuestion(*), Task(*)
---

## Adversarial Code Review

You orchestrate adversarial code review. Finding must survive refute + judge before reach user. False positive die on way.

### Input

Optional branch: `$ARGUMENTS`

### Step 1 - Resolve the target diff

Base branch: `main` if `git rev-parse --verify main` succeed, else `master`.

- **No `$ARGUMENTS`** → review **working + staged**: `git diff HEAD`. OK on any branch, incl main/master.
- **`$ARGUMENTS` is branch** (verify `git rev-parse --verify "$ARGUMENTS"`) → review branch commits: `git diff <base>...<ARGUMENTS>`.
  - `$ARGUMENTS` equal base branch → stop: "Niente da revisionare: il branch coincide con la base."
- **Guard**: branch mode resolve to `main`/`master` (e.g. current branch main, passed explicit) → stop, tell user pass feature branch, or run no-arg for working/staged.

Range: no `$ARGUMENTS` → `HEAD` (untracked files included, by script in Step 2; never `git add -N`); branch → `<base>...<ARGUMENTS>`. Diff empty and (no-arg) no untracked file (`git ls-files --others --exclude-standard`) → tell user nothing to review, stop.

### Step 2 - Context and project rules (script)

Run `mktemp -d` once; write printed path literally wherever this command say `<WORK>` (shell variables don't survive between Bash calls). Then:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review-rules.mjs" context <WORK> <range>
```

Script write `<WORK>/context.json`, `<WORK>/diff.patch` (whole diff minus lockfiles; `HEAD` range add untracked files as new files) and, when lockfiles changed, `<WORK>/lockfiles.patch`. JSON give:
- `root`, `diff`, `lockfiles` (paths, `lockfiles` null when none);
- `files`: each with `added` line ranges, `untracked: true` / `lockfile: true` when so;
- `agents`: object `{path, imports}` (`AGENTS.md`, else `CLAUDE.md`, + files it import with `@`), or null;
- `stack_skills`: `[{name, path}]` from ``Stack skill:`` / ``Skill di stack:`` line, `path` = its `SKILL.md` (null when not installed locally);
- `rules`: `.claude/rules/*.md` whose `paths:` match a changed file, each with `applies_to`;
- `warnings`.

Trust it: never match globs, compute added lines or build the diff yourself.

Script fail (no `node` ≥ 20, non-zero exit) → do it by hand: diff of range to `<WORK>/diff.patch` (lockfiles apart), plus untracked files in no-arg mode (whole file = added lines); added lines from same range with `-U0`; rules = `.claude/rules/*.md` whose `paths:` match a changed file (`**` any depth, `*` inside one segment, `{a,b}` alternatives; no `paths:` = all files). Header warning: "project rules matched by the model, not by the script".

No `agents`, `stack_skills` or `rules` → no rules finder; report header say "no project rules found".

### Step 3 - Find (parallel)

Launch parallel:
- five `reviewer-agent` sub-agents, one per dimension: `correctness`, `security`, `performance`, `design`, `tests`;
- one more with `DIMENSION: rules` when Step 2 found sources.

Each agent prompt hold:
```
ROLE: finder
DIMENSION: <dimension>
DIFF: <WORK>/diff.patch  (lockfiles: <WORK>/lockfiles.patch, read only when relevant)
CONTEXT: <WORK>/context.json
```

Finder return `findings`, `questions`, and (rules) `checked`. Result missing or not structured (agent died, timed out) = **gap**, never clean: relaunch once; fail again → header warning naming dimension.

Collect findings one list, stable ids (`SEC-1`, `BUG-2`, `RULE-1`, ...).

**Merge duplicates** before refute: findings on same file, overlapping or near lines (within ~5), same root cause = one finding. Survivor: rules finding when its `source` apply to file, else highest severity, tie → lowest id. List absorbed ids in `merged`. Id is a label: survivor keep it even if judge later change dimension. Same for `questions`: one per meaning. Questions skip refute + judge.

Zero findings + zero questions all dimension → report clean bill, stop.

### Step 4 - Refute (parallel)

**Each** finding, launch `reviewer-agent` parallel:
```
ROLE: refuter
<the finding, verbatim>
DIFF: <WORK>/diff.patch
CONTEXT: <WORK>/context.json
```

Pair every finding with refutation. Refutation missing → relaunch once; still missing → judge get "no refutation".

### Step 5 - Judge (parallel)

**Each** finding+refutation pair, launch `reviewer-agent` parallel:
```
ROLE: judge
FINDING: <the finding>
REFUTATION: <the refutation>
DIFF: <WORK>/diff.patch
CONTEXT: <WORK>/context.json
```

Verdict missing → relaunch once; still missing → `uncertain`. Partition by verdict and final `kind`:
- `confirmed` + `kind: diff` → survive, go to report + fix choice
- `confirmed` + `kind: preexisting` → pre-existing bug: report only, **never auto-fix**, not offered in Step 7
- `rejected` → drop (keep count)
- `uncertain` → report separate section, **never auto-fix**

Use judge's corrected `file`/`line`/`source`/`dimension`.

**Mechanical checks** on all `confirmed` (both kinds): write them as JSON array (`id`, `kind`, `file`, `line`, `dimension`, `source`) to `<WORK>/confirmed.json`, run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review-rules.mjs" check <WORK>/context.json <WORK>/confirmed.json
```

Return `kept` + `discarded` (with `reason`). Discarded when: `diff` finding not on a line the diff add; cited rule file not among project rules; file outside rule's `paths:`; cited rule text not in file. Skill citations pass through. Only `kept` go on; `discarded` go to report. Script unavailable → skip, header warning.

### Step 6 - Report

Present to user:
- **Header warnings**: gaps (Step 3-5), context `warnings`, "no project rules found", script fallbacks.
- **Confirmed findings**, group by severity (critical → low). Each: id, `file:line`, claim, source (rules findings), suggested fix, final severity.
- **Pre-existing bugs**: id, `file:line`, claim, why not from diff.
- **Uncertain findings** separate section (flagged, not auto-actionable).
- **Questions for the author**: Step 3 `questions`.
- **Rules checked**: rules finder `checked` list.
- **Discarded by mechanical checks**: id, claim, reason.
- One-line tally: `N confirmed, P pre-existing, M uncertain, K rejected, D discarded by checks (of T total found)`.

Nothing in any section → say diff passed adversarial review, stop.

### Step 7 - Selective fix decision

Use `AskUserQuestion` (multiSelect) listing each **confirmed `diff`** finding by id + short claim. User pick which fix. Include **"Nessuno"** option. Uncertain + pre-existing not offered here.

### Step 8 - Challenge before executing

Before apply anything, show user exact set of selected fixes, ask (`AskUserQuestion`): **Applica** / **Contesta un fix** / **Annulla**.

- **Contesta**: user name fix, give counter-argument. Re-run `reviewer-agent` (`ROLE: judge`) on that finding with user challenge as new evidence. Verdict flip to `rejected` → drop fix; else keep. Return to this step.
- **Annulla**: skip all fix, end with report.
- **Applica**: proceed step 9 with confirmed selection.

### Step 9 - Apply fixes

Each selected fix, launch `@task-executor-agent` sub-agent (parallel when fix touch different file; sequential when same file). Pass as task: finding `file:line`, claim, `suggested_fix`, plus: "After the change, run the project's tests that cover the touched files (narrowest command available). Report `status: done | partial | failed`, what changed, test result, and for partial/failed what remains and why."

Collect result, present final summary: per fix status, files changed, test result. `partial`/`failed` → show what remains, ask user (`AskUserQuestion`): accept as is / retry with their guidance / revert that fix. Never retry automatically. Delete `<WORK>`.

### Rules

- Never present finding not passed refute + judge.
- Never auto-fix `uncertain` or `preexisting`.
- Questions not findings: listed, never refuted, judged or fixed.
- Gap never count as clean: relaunch once, then warn.
- Globs, added lines, citation checks: script, never you - except fallback, flagged in header.
- Never paste diff into agent prompts: pass `<WORK>/diff.patch` path.
- All find/refute/judge agent analysis-only (`reviewer-agent`); only fix apply (`task-executor-agent`) may modify file.
- Run each phase agents parallel - this the point of workflow.
- Keep finding id stable across all phase so user track them; merged ids shown next to survivor.
