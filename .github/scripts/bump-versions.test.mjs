import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bumpLevel, inc } from './bump-versions.mjs'

test('bumpLevel', () => {
  assert.equal(bumpLevel(['fix: typo', 'docs: readme']), 'patch')
  assert.equal(bumpLevel(['fix: typo', 'feat(skill): new rule']), 'minor')
  assert.equal(bumpLevel(['feat!: drop command']), 'major')
  assert.equal(bumpLevel(['feat: x\n\nBREAKING CHANGE: renamed']), 'major')
  assert.equal(bumpLevel(['chore: mention feat: in body']), 'patch')
})

test('inc', () => {
  assert.equal(inc('1.5.1', 'patch'), '1.5.2')
  assert.equal(inc('1.5.1', 'minor'), '1.6.0')
  assert.equal(inc('1.5.1', 'major'), '2.0.0')
})
