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

Range: no `$ARGUMENTS` → `HEAD`; branch → `<base>...<ARGUMENTS>`. Diff empty → tell user nothing to review, stop.

### Step 2 - Context and project rules (script)

Run `mktemp -d` once; write printed path literally wherever this command say `<WORK>` (shell variables don't survive between Bash calls). Then:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review-rules.mjs" context <range> > <WORK>/context.json
```

JSON give: `root`, `files` (each with `added` line ranges), `agents` (`AGENTS.md`, else `CLAUDE.md`, + files it import with `@`), `stack_skills` (from ``Stack skill:`` / ``Skill di stack:`` line), `rules` (`.claude/rules/*.md` whose `paths:` match a changed file, each with `applies_to`), `warnings`. Trust it: never match globs or compute added lines yourself.

Script fail (no `node` ≥ 20, non-zero exit) → do it by hand: added lines from same range with `-U0`; rules = `.claude/rules/*.md` whose `paths:` match a changed file (`**` any depth, `*` inside one segment, `{a,b}` alternatives; no `paths:` = all files). Header warning: "project rules matched by the model, not by the script".

No `agents`, `stack_skills` or `rules` → no rules finder; report header say "no project rules found".

### Step 3 - Find (parallel)

Launch parallel:
- five `reviewer-agent` sub-agents, one per dimension: `correctness`, `security`, `performance`, `design`, `tests`;
- one more with `DIMENSION: rules` when Step 2 found sources.

Each agent prompt hold:
```
ROLE: finder
DIMENSION: <dimension>
<the diff>
CONTEXT: <WORK>/context.json (changed files, added lines, rules with applies_to)
```

Finder return `findings`, `questions`, and (rules) `checked`. Result missing or not structured (agent died, timed out) = **gap**, never clean: relaunch once; fail again → header warning naming dimension.

Collect findings one list, stable ids (`SEC-1`, `BUG-2`, `RULE-1`, ...).

**Merge duplicates** before refute: findings on same file, overlapping or near lines (within ~5), same root cause = one finding. Keep rules finding when its `source` apply to file, else highest severity; list absorbed ids in `merged`. Same for `questions`: one per meaning. Questions skip refute + judge.

Zero findings + zero questions all dimension → report clean bill, stop.

### Step 4 - Refute (parallel)

**Each** finding, launch `reviewer-agent` parallel:
```
ROLE: refuter
<the finding, verbatim>
<the diff>
CONTEXT: <WORK>/context.json
```

Pair every finding with refutation. Refutation missing → relaunch once; still missing → judge get "no refutation".

### Step 5 - Judge (parallel)

**Each** finding+refutation pair, launch `reviewer-agent` parallel:
```
ROLE: judge
FINDING: <the finding>
REFUTATION: <the refutation>
<the diff>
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

Each selected fix, launch `@task-executor-agent` sub-agent (parallel when fix touch different file; sequential when same file). Pass finding `file:line`, claim, `suggested_fix` as task.

Collect result, present final summary: which fix applied, which file changed, any failed. Delete `<WORK>`.

### Rules

- Never present finding not passed refute + judge.
- Never auto-fix `uncertain` or `preexisting`.
- Questions not findings: listed, never refuted, judged or fixed.
- Gap never count as clean: relaunch once, then warn.
- Globs, added lines, citation checks: script, never you - except fallback, flagged in header.
- All find/refute/judge agent analysis-only (`reviewer-agent`); only fix apply (`task-executor-agent`) may modify file.
- Run each phase agents parallel - this the point of workflow.
- Keep finding id stable across all phase so user track them; merged ids shown next to survivor.
