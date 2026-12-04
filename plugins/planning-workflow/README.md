# Planning Workflow Plugin

Plan and execute complex prompts by decomposing them into structured, parallel tasks.

## Overview

This plugin helps you tackle complex, multi-step tasks by:
1. Bootstrapping a `.plans/` directory (auto-added to `.gitignore`)
2. Decomposing a complex prompt into atomic tasks with dependencies
3. Presenting an interactive plan for review and approval
4. Saving each task as a separate file for independent tracking
5. Optionally executing tasks immediately or deferring to later
6. Executing tasks in parallel phases using sub-agents
7. Updating the plan index in real-time after every task completion
8. Presenting a final summary and offering cleanup of planning files

## Commands

### `/planning-workflow:plan <prompt>`

Full planning-to-execution workflow in a single command.

**Planning phase:**
- Bootstraps `.plans/` directory and ensures it's in `.gitignore`
- Analyzes the prompt and breaks it into atomic, executable tasks
- Maps dependencies between tasks and groups independent ones into parallel phases
- Presents the plan interactively for approval/modification
- Saves the approved plan as a directory structure:
  ```
  .plans/<timestamp>-<slug>/
  ├── plan.md              # Plan index with status table per phase
  └── tasks/
      ├── task-1.1.md      # Individual task file with frontmatter
      ├── task-1.2.md
      └── task-2.1.md
  ```

**Execution phase (optional):**
- After saving, asks whether to execute immediately or defer
- If executing: runs the full execution flow (same as `task-exec`)
- After completion: presents a detailed summary and asks whether to delete or keep planning files

### `/planning-workflow:task-exec [plan-directory]`

Executes tasks from a previously saved plan.

- Reads the plan directory (or the most recent one in `.plans/`)
- Discovers task files and loads metadata (phase, status, agent, dependencies)
- Launches parallel sub-agents for independent tasks within each phase
- Updates each task file and the plan index after **every single task completion**
- Handles failures with retry/skip/abort options
- Presents a detailed final summary with per-task results and files modified
- Asks whether to delete or keep the planning files

### `/planning-workflow:adversarial-review [branch]`

Adversarial code review: findings must survive a refutation and a judgment before they reach you.

- **Target**: no argument → working + staged changes (`git diff HEAD`, allowed on any branch). A branch argument → that branch's commits vs the base (`main`/`master`). Refuses branch mode when it resolves to `main`/`master`.
- **Context** (`scripts/review-rules.mjs context`, Node ≥ 20, no dependencies): writes the diff to a file that agents read by path (lockfiles in a separate patch; with no argument, untracked files are included without touching the index), the lines each file adds, `AGENTS.md` (or `CLAUDE.md`), the `.claude/rules/*.md` whose `paths:` match the changed files, and the stack skill named in `AGENTS.md` with the path of its `SKILL.md`, which the rules finder must read. Glob matching is done by the script, not the model; without Node the model does it and the report says so.
- **Find** (parallel): five `reviewer-agent` sub-agents, one per dimension — `correctness`, `security`, `performance`, `design`, `tests` — plus a `rules` finder that checks the diff against the project rules as a checklist and lists every rule it checked. Findings are anchored on lines the diff adds; style a linter already checks is never reported; questions only the author can answer are listed apart. A finder that returns nothing is relaunched once, then flagged — never counted as clean.
- **Refute** (parallel): one agent per finding tries to demolish it (false positive, already handled, unreachable, linter-covered, rule misquoted). A real bug the diff did not cause is reclassified as pre-existing instead of dropped.
- **Judge** (parallel): one agent per finding+refutation returns `confirmed` / `rejected` / `uncertain`, correcting a wrong line or source instead of rejecting. Only confirmed findings reach the report; uncertain findings and pre-existing bugs are reported separately and never auto-fixed.
- **Mechanical checks** (`scripts/review-rules.mjs check`): a confirmed finding is dropped, with its reason shown, when it is not on a line the diff adds, or when the rule it cites does not exist, does not say what it quotes, or does not apply to that file.
- **Fix**: selective, opt-in. You pick which confirmed findings to fix, can **challenge** any of them before execution (re-judged with your counter-argument), then fixes are applied by `task-executor-agent`, which runs the tests covering the touched files and reports `done` / `partial` / `failed`; a partial or failed fix is shown to you to accept, retry with guidance or revert — never retried automatically.

## Plan File Structure

### Plan index (`plan.md`)

```markdown
---
title: Refactor Auth System
created: 2025-01-15T10:30:00Z
status: approved | in-progress | completed | partial
total-tasks: 5
phases: 3
completed-tasks: 0
failed-tasks: 0
---

# Refactor Auth System

## Phase 1: Research
**Execution**: parallel

| Task | Title | Status |
|------|-------|--------|
| [1.1](tasks/task-1.1.md) | Analyze current auth flow | pending |
| [1.2](tasks/task-1.2.md) | Review JWT libraries | pending |
```

### Task file (`tasks/task-1.1.md`)

```markdown
---
id: "1.1"
title: Analyze current auth flow
phase: 1
status: pending
agent: general-purpose
dependencies: []
created: 2025-01-15T10:30:00Z
---

# Task 1.1: Analyze current auth flow

## Description
Read and document the current authentication middleware...

## Expected Outcome
A clear understanding of the existing auth flow...

## Context
- src/middleware/auth.ts
- src/routes/login.ts
```

## Agents

### planner-agent
Planning specialist that handles the full decomposition workflow: resume check, prompt analysis, atomic task identification, dependency mapping, phase organization, plan persistence, and user iteration. Invoked automatically by the `prompt-decomposition` skill.

### task-executor-agent
Specialized agent for executing a single task from a plan. Receives the full task file content as a prompt and executes it autonomously, returning:
- Files created or modified
- Key decisions made
- Issues encountered
- Verification results

### reviewer-agent
Adversarial code reviewer used by `/planning-workflow:adversarial-review`. Analysis-only (never modifies files). Plays exactly one role per invocation — `finder` (one of six dimensions, including `rules`), `refuter`, or `judge` — selected by the `ROLE:` field in its prompt, and returns a structured result grounded in `file:line` references.

### documenter-agent
Technical documentation writer used by the `code-implementation` skill. Surveys the implemented code, decides a topic breakdown, and writes English documentation: a `README.md` in the project root, topic-split files under `docs/`, mandatory Architecture Decision Records (ADRs) under `docs/adr/` (Nygard format, with an index), and the mandatory agent instructions (`AGENTS.md` under 200 lines with no imports, `CLAUDE.md` importing it, area rules in `.claude/rules/` with `paths:`, rationale in the ADRs). Merges into an existing README instead of clobbering it.

## Skills

### code-implementation
End-to-end code delivery pipeline. Auto-activates when you ask to **implement/build/develop** something (e.g. "implementa", "build this feature", "sviluppa") rather than just plan it. Runs four phases in sequence:
1. **Plan & Execute** — decompose and run the tasks (via `planner-agent`)
2. **Adversarial Review** — find → refute → judge over the produced code (via `reviewer-agent`), applying approved fixes
3. **Documentation** — `README.md` + topic-split `docs/` + mandatory ADRs in `docs/adr/` + `AGENTS.md` and `.claude/rules/`, in English (via `documenter-agent`)
4. **Wrap up** — final summary and optional `.plans/` cleanup

For planning only (no build), use `prompt-decomposition` instead.

### prompt-decomposition
This skill **auto-activates** when your prompt contains planning-related keywords (e.g. "pianifica", "plan this", "break down", "scomponi", "structured approach", "step by step plan"). When triggered, it automatically runs the full planning workflow — no need to invoke `/planning-workflow:plan` explicitly.

It also provides best practices applied during decomposition:
- **Atomicity**: each task does exactly one thing
- **Independence**: maximize tasks that can run in parallel
- **Clarity**: unambiguous descriptions with specific file paths and expected outcomes
- **Completeness**: the full set of tasks covers the original prompt
- Dependency mapping strategies (data, order, resource dependencies)
- Phase organization patterns (research, implementation, integration, verification)
- Common decomposition patterns for features, refactoring, and bug fixes

## Installation

```bash
/plugin marketplace add /path/to/fgiova-claude-marketplace
/plugin install planning-workflow@fgiova-claude-marketplace
```

## Usage

```bash
# Create a plan and optionally execute it immediately
/planning-workflow:plan "Refactor the authentication system to use JWT tokens, add refresh token support, update all API endpoints, and write integration tests"

# Or just ask naturally — the skill auto-activates on planning keywords:
# "pianifica il refactoring del sistema di autenticazione"
# "plan the migration to JWT tokens"
# "break down this feature into tasks"

# Execute a previously saved plan
/planning-workflow:task-exec .plans/2025-01-15-refactor-auth/
```

## How It Works

1. **Bootstrap**: ensures `.plans/` exists and is git-ignored
2. **Decompose**: breaks the prompt into atomic tasks with dependencies
3. **Review**: presents the plan interactively, iterates until approved
4. **Save**: writes `plan.md` index + one file per task in `tasks/`
5. **Execute** (now or later): launches parallel sub-agents per phase
6. **Track**: updates task files and plan index after every completion
7. **Report**: detailed summary with per-task results and modified files
8. **Cleanup**: optionally deletes all planning files

## License

MIT
