import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  apply,
  createSkillProvider,
  inject,
  name,
  parseFrontmatter,
  parseSkillMarkdown,
} from './index.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const EXPECTED_SKILLS = [
  'brainstorming',
  'debugging',
  'delegating',
  'executing-plans',
  'grilling',
  'grounding',
  'handoff',
  'red-teaming',
  'writing-skills',
]

test('plugin exports expected Cordis metadata and zero-dep manifest', () => {
  assert.equal(name, 'research-foundation')
  assert.deepEqual(inject, ['systemPrompt', 'skills'])

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@dearcat/research-foundation')
  assert.equal(pkg.version, '0.8.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.dsh?.bundle?.patch, './dsh/cordis.patch.yml')
  assert.equal(existsSync(join(REPO_ROOT, pkg.dsh.bundle.patch)), true)
})

test('parseFrontmatter handles colons, quotes, block scalars, and booleans', () => {
  const sample = [
    '---',
    'name: demo-skill',
    'description: evidence before opinion：colon: inside value # inline comment',
    'whenToUse: |',
    '  line one',
    '  line two',
    'disable-model-invocation: true',
    'user-invocable: "false"',
    '---',
    '',
    '# Heading',
    'Body text.',
  ].join('\n')

  const parsed = parseSkillMarkdown(sample, '/tmp/demo/SKILL.md', '/tmp/demo')
  assert.equal(parsed.name, 'demo-skill')
  assert.equal(parsed.description, 'evidence before opinion：colon: inside value')
  assert.equal(parsed.whenToUse, 'line one\nline two')
  assert.deepEqual(parsed.invocation, { modelInvocable: false, userInvocable: false })
  assert.equal(parsed.source, 'bundled')
  assert.equal(parsed.provider, 'research-foundation')
  assert.deepEqual(parsed.resourceBase, { kind: 'directory', path: '/tmp/demo' })
  assert.equal(parsed.content, '# Heading\nBody text.')

  assert.equal(parseFrontmatter('no frontmatter'), undefined)
  assert.throws(() => parseSkillMarkdown('---\nname: Invalid_Name\ndescription: x\n---\nbody', 'x', 'y'))
})

test('skill provider discovers and loads all 9 bundled process skills', async () => {
  const provider = createSkillProvider(join(REPO_ROOT, 'skills'))
  assert.equal(provider.name, 'research-foundation')

  const candidates = await provider.list()
  assert.deepEqual(candidates.map(c => c.name), EXPECTED_SKILLS)

  for (const candidate of candidates) {
    assert.equal(candidate.provider, 'research-foundation')
    assert.equal(candidate.source, 'bundled')
    assert.equal(candidate.rank, 600)
    assert.equal(candidate.resourceBase?.kind, 'directory')
    assert.equal(candidate.resourceBase?.path, join(REPO_ROOT, 'skills', candidate.name))

    const expectedModelInvocable = candidate.name !== 'handoff' && candidate.name !== 'red-teaming'
    assert.deepEqual(candidate.invocation, {
      modelInvocable: expectedModelInvocable,
      userInvocable: true,
    })

    const def = await provider.get(candidate)
    assert.ok(def !== undefined)
    assert.equal(def.name, candidate.name)
    assert.equal(def.content.startsWith('---'), false)
    assert.ok(def.content.length > 0)
  }
})

test('apply registers standing principles, skills provider, and idempotent subagent hook', async () => {
  const sections = []
  const providers = []
  const preStepListeners = []

  const ctx = {
    systemPrompt: {
      section(def) {
        sections.push(def)
        return () => {}
      },
    },
    skills: {
      registerProvider(factory) {
        const controller = new AbortController()
        providers.push(factory({ signal: controller.signal, invalidate() {} }))
        return () => controller.abort()
      },
    },
    on(event, listener) {
      if (event === 'agent/pre-step') preStepListeners.push(listener)
      return () => {}
    },
  }

  apply(ctx)

  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'research-foundation:principles')
  assert.equal(sections[0].order, 50)
  assert.equal(sections[0].interpolate, false)
  assert.match(sections[0].text, /# research-foundation 常驻原则/)
  assert.match(sections[0].text, /能依据任务定义或已认可的规范，推导出规则/)

  assert.equal(providers.length, 1)
  const skills = await providers[0].list()
  assert.equal(skills.length, 9)

  assert.equal(preStepListeners.length, 1)
  const listener = preStepListeners[0]

  const userPrompt = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  const runtimeCtx = { id: 'r1', role: 'user', content: [{ type: 'text', text: 'ctx' }], source: { kind: 'runtime-context' } }

  // 1. Main agent receives no subagent increment
  const mainDecision = await listener(
    { agent: { session: { header: {}, surface: { nodes: [] }, eventAt: () => undefined } }, step: 1 },
    async () => ({ kind: 'enter', messages: [userPrompt, runtimeCtx] }),
  )
  assert.equal(mainDecision.messages.length, 2)

  // 2. Rejected or empty step-1 turns are left untouched
  const rejected = await listener(
    { agent: { session: { header: { origin: 'subagent' }, surface: { nodes: [] }, eventAt: () => undefined } }, step: 1 },
    async () => ({ kind: 'reject' }),
  )
  assert.deepEqual(rejected, { kind: 'reject' })

  const emptyStep1 = await listener(
    { agent: { session: { header: { origin: 'subagent' }, surface: { nodes: [] }, eventAt: () => undefined } }, step: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(emptyStep1, { kind: 'enter', messages: [] })

  // 3. Subagent step 1 receives subagent increment before runtime-context
  const subStep1 = await listener(
    { agent: { session: { header: { origin: 'subagent' }, surface: { nodes: [] }, eventAt: () => undefined } }, step: 1 },
    async () => ({ kind: 'enter', messages: [userPrompt, runtimeCtx] }),
  )
  assert.equal(subStep1.messages.length, 3)
  assert.equal(subStep1.messages[0], userPrompt)
  assert.equal(subStep1.messages[1].source.kind, 'research-foundation:subagent')
  assert.equal(subStep1.messages[1].source.form, 'instructions')
  assert.match(subStep1.messages[1].content[0].text, /# 子代理增量/)
  assert.equal(subStep1.messages[2], runtimeCtx)

  // 4. Subsequent steps are idempotent once recorded in session surface
  const injectedEvent = { type: 'user/message', data: subStep1.messages[1] }
  const subStep2 = await listener(
    {
      agent: {
        session: {
          header: { origin: 'subagent' },
          surface: { nodes: [0] },
          eventAt: seq => (seq === 0 ? injectedEvent : undefined),
        },
      },
      step: 2,
    },
    async () => ({ kind: 'enter', messages: [runtimeCtx] }),
  )
  assert.equal(subStep2.messages.length, 1)
  assert.equal(subStep2.messages[0], runtimeCtx)
})
