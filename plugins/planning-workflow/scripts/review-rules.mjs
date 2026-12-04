#!/usr/bin/env node
// Mechanical parts of the adversarial review, kept out of the model:
//   context <git diff range...>         changed files, added lines, project rules matched to files
//   check <context.json> <findings.json> drop confirmed findings whose anchor or cited rule does not hold
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'

export function globToRegExp(glob) {
  let re = ''
  let braces = 0
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '{') {
      braces++
      re += '(?:'
    } else if (c === '}' && braces) {
      braces--
      re += ')'
    } else if (c === ',' && braces) re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export const matchesAny = (file, globs) => globs.some((g) => globToRegExp(g.replace(/^\.?\//, '')).test(file))

export function frontmatterPaths(text) {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!fm) return null
  const lines = fm[1].split(/\r?\n/)
  const i = lines.findIndex((l) => /^paths\s*:/.test(l))
  if (i < 0) return null
  const unquote = (s) => s.trim().replace(/^['"]|['"]$/g, '')
  const inline = lines[i].replace(/^paths\s*:/, '').trim()
  if (inline.startsWith('[')) {
    const quoted = [...inline.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2])
    return quoted.length ? quoted : inline.slice(1, -1).split(',').map(unquote).filter(Boolean)
  }
  if (inline) return [unquote(inline)]
  const out = []
  for (const l of lines.slice(i + 1)) {
    const m = l.match(/^\s+-\s+(.+)$/)
    if (!m) break
    out.push(unquote(m[1]))
  }
  return out
}

export function addedLines(unifiedDiff) {
  const files = new Map()
  let current = null
  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('+++ ')) {
      current = line === '+++ /dev/null' ? null : line.slice(6)
      if (current) files.set(current, [])
      continue
    }
    const hunk = current && line.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/)
    if (!hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count > 0) files.get(current).push([start, start + count - 1])
  }
  return files
}

const stripMd = (s) => s.replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()

function imports(file) {
  let inFence = false
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence
    if (inFence) continue
    for (const m of line.matchAll(/(?:^|\s)@(\.{0,2}\/?[\w./-]+\.md)\b/g)) {
      const target = normalize(join(dirname(file), m[1]))
      if (existsSync(target)) out.push(target)
    }
  }
  return out
}

function context(range) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const root = git('rev-parse', '--show-toplevel').trim()
  process.chdir(root)
  const added = addedLines(git('diff', '-U0', '--no-color', '--no-ext-diff', ...range))
  const changed = git('diff', '--name-only', ...range).split('\n').filter(Boolean)
  const files = changed.map((path) => ({ path, added: added.get(path) ?? [] }))
  const warnings = []

  const agentsPath = ['AGENTS.md', 'CLAUDE.md'].find(existsSync) ?? null
  const agents = agentsPath && { path: agentsPath, imports: imports(agentsPath) }
  const stackSkills = []
  for (const f of agents ? [agents.path, ...agents.imports] : []) {
    for (const m of readFileSync(f, 'utf8').matchAll(/^(?:Stack skill|Skill di stack):(.*)$/gm)) {
      stackSkills.push(...[...m[1].matchAll(/`([^`]+)`/g)].map((s) => s[1]))
    }
  }

  const rules = []
  const dir = '.claude/rules'
  const ruleFiles = existsSync(dir)
    ? readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => join(dir, f))
    : []
  for (const path of ruleFiles) {
    const globs = frontmatterPaths(readFileSync(path, 'utf8'))
    if (!globs) warnings.push(`${path} has no paths: it loads in every session`)
    const appliesTo = changed.filter((f) => !globs || matchesAny(f, globs))
    if (appliesTo.length) rules.push({ path, paths: globs, applies_to: appliesTo })
  }
  return { root, range, files, agents, stack_skills: [...new Set(stackSkills)], rules, warnings }
}

// "12", "12-15", "24, 29, 42" or "8-11, 20" → [[12,12]], [[12,15]], …
export const lineRanges = (line) =>
  String(line)
    .split(',')
    .map((part) => part.split(/[-–:]/).map(Number).filter(Number.isFinite))
    .filter((r) => r.length)
    .map(([from, to = from]) => [from, to])

export function check(ctx, findings) {
  const kept = []
  const discarded = []
  const drop = (f, reason) => discarded.push({ ...f, reason })
  const ruleFiles = new Map(ctx.rules.map((r) => [r.path, r]))
  const agentFiles = ctx.agents ? [ctx.agents.path, ...ctx.agents.imports] : []

  for (const f of findings) {
    if (f.kind !== 'preexisting') {
      const file = ctx.files.find((x) => x.path === f.file)
      if (!file) {
        drop(f, `${f.file} is not changed by the diff`)
        continue
      }
      if (!lineRanges(f.line).some(([from, to]) => file.added.some(([a, b]) => from <= b && to >= a))) {
        drop(f, `${f.file}:${f.line} is not a line the diff adds`)
        continue
      }
    }
    const source = f.dimension === 'rules' && f.source ? f.source : null
    if (source && !source.startsWith('skill ')) {
      const [cited, ...rest] = source.split('›').map((s) => s.trim())
      const text = rest.join('›')
      if (!ruleFiles.has(cited) && !agentFiles.includes(cited)) {
        drop(f, `cited rule file ${cited} is not among the project rules for this diff`)
        continue
      }
      const rule = ruleFiles.get(cited)
      if (rule && !rule.applies_to.includes(f.file)) {
        drop(f, `${f.file} is outside the paths: of ${cited}`)
        continue
      }
      if (text && !stripMd(readFileSync(cited, 'utf8')).includes(stripMd(text))) {
        drop(f, `"${text}" is not in ${cited}`)
        continue
      }
    }
    kept.push(f)
  }
  return { kept, discarded }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...args] = process.argv.slice(2)
  if (cmd === 'context' && args.length) console.log(JSON.stringify(context(args), null, 2))
  else if (cmd === 'check' && args.length === 2) {
    const [ctx, findings] = args.map((p) => JSON.parse(readFileSync(p, 'utf8')))
    process.chdir(ctx.root)
    console.log(JSON.stringify(check(ctx, findings), null, 2))
  } else {
    console.error('usage: review-rules.mjs context <git diff range...> | check <context.json> <findings.json>')
    process.exit(2)
  }
}
