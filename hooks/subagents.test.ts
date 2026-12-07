import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { routeSubagent } from './rules.ts'
import { agentFiles } from './skills.ts'

const sub = { description: 'Task', subagentType: 'general-purpose', topModel: 'opus' }

test('a subagent brief is routed by search, design or default', () => {
  expect(routeSubagent({ ...sub, prompt: 'où est défini route() ?' })).toMatchObject({ model: 'haiku', effort: 'low' })
  expect(routeSubagent({ ...sub, subagentType: 'Explore', prompt: 'x'.repeat(3000) }).model).toBe('haiku')
  expect(routeSubagent({ ...sub, prompt: 'Concevoir l’architecture du cache de sessions.' })).toMatchObject({
    model: 'opus',
    effort: 'high',
  })
  expect(routeSubagent({ ...sub, description: 'Security review', prompt: 'Read hooks/ and report.' }).model).toBe('opus')
  expect(routeSubagent({ ...sub, subagentType: 'Plan', prompt: 'Lay out the steps.' }).model).toBe('opus')
  expect(routeSubagent({ ...sub, prompt: 'Corrige le test qui échoue dans hooks/rules.test.ts.' })).toMatchObject({
    model: 'sonnet',
    effort: 'medium',
  })
})

test('a long brief is not hard for its length or a word deep inside it', () => {
  const brief = `Mets à jour le README.\n${'détail '.repeat(300)}\nNe touche pas à la sécurité.`
  expect(routeSubagent({ ...sub, prompt: brief }).model).toBe('sonnet')
})

test('an agent type is looked up in the project, then the user folder', () => {
  expect(agentFiles('tools:reviewer', 'C:\\repo', 'C:/Users/me/.claude')).toEqual([
    'C:\\repo/.claude/agents/reviewer.md',
    'C:/Users/me/.claude/agents/reviewer.md',
  ])
  expect(agentFiles('../x', '/repo', '/home/me/.claude')).toEqual([])
})

const SPAWN = {
  tool_use_id: 'toolu_1',
  prompt: 'Corrige le test qui échoue dans hooks/rules.test.ts.',
  description: 'Fix test',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: false,
  fork: false,
} as const

type Engine = { files?: Record<string, string>; env?: Record<string, string> }

/** Stands for the engine beneath the mod; records what reached it. */
const engine = (on: On, { files = {}, env = {} }: Engine = {}) => {
  const seen: { spawn?: string; steps: { model: string; effort?: unknown }[] } = { steps: [] }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('session.cwd', () => ({ value: '/repo' }))
  // The engine hands the mod's paths over resolved (`C:\repo\...` on Windows).
  const norm = (path: string): string => path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
  on('fs.exists', (_, e) => ({ value: norm(e.path) in files }))
  on('fs.read', (_, e) => ({ value: files[norm(e.path)] ?? '' }))
  on('agent.spawn', (_, e) => {
    seen.spawn = e.model
    return { model: e.model ?? e.parentModel, agentId: 'a1' }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    seen.steps.push({ model: e.model, effort: e.effort })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return seen
}

const step = async ($: any, agentId: string | undefined, model = 'sonnet') => {
  const stream = $.turn.step({ turnId: 't1', index: 0, model, effort: 'xhigh', messageCount: 1, agentId })
  for await (const _ of stream) void _
  return stream.result
}

test('a subagent spawned without model is routed, with its effort', async ($, on) => {
  const seen = engine(on)
  await $.agent.spawn({ ...SPAWN })
  await $.turn.start({ text: SPAWN.prompt, turnId: 't1', agentId: 'a1' })
  await step($, 'a1')
  expect(seen.spawn).toBe('sonnet')
  expect(seen.steps[0]).toEqual({ model: 'sonnet', effort: 'medium' })
})

test('a subagent spawned with a model keeps it and its effort', async ($, on) => {
  const seen = engine(on)
  await $.agent.spawn({ ...SPAWN, model: 'opus' })
  await step($, 'a1', 'opus')
  expect(seen.spawn).toBe('opus')
  expect(seen.steps[0]).toEqual({ model: 'opus', effort: 'xhigh' })
})

test('a fork, a definition with a model or the subagent default env are left alone', async ($, on) => {
  const seen = engine(on, {
    files: { '/repo/.claude/agents/reviewer.md': '---\nname: reviewer\nmodel: inherit\n---\n' },
  })
  await $.agent.spawn({ ...SPAWN, fork: true })
  expect(seen.spawn).toBeUndefined()
  await $.agent.spawn({ ...SPAWN, subagentType: 'reviewer' })
  expect(seen.spawn).toBeUndefined()
  await $.agent.spawn({ ...SPAWN, provider: { plugin: 'other', tier: 'user' } })
  expect(seen.spawn).toBeUndefined()
})

test('CLAUDE_CODE_SUBAGENT_MODEL decides the model', async ($, on) => {
  const seen = engine(on, { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' } })
  await $.agent.spawn({ ...SPAWN })
  expect(seen.spawn).toBeUndefined()
})

test('a definition without model is routed and keeps its own effort', async ($, on) => {
  const seen = engine(on, {
    files: { '/repo/.claude/agents/fixer.md': '---\nname: fixer\neffort: low\n---\n' },
  })
  await $.agent.spawn({ ...SPAWN, subagentType: 'fixer', provider: { plugin: 'other', tier: 'user' } })
  await step($, 'a1')
  expect(seen.spawn).toBe('sonnet')
  expect(seen.steps[0]?.effort).toBe('low')
})

test("a skill loaded in a routed subagent keeps its own effort", async ($, on) => {
  const seen = engine(on, {
    files: { '/repo/.claude/skills/review/SKILL.md': '---\nname: review\neffort: high\n---\n' },
  })
  on('tool.call', () => ({ result: {} }))
  await $.agent.spawn({ ...SPAWN })
  await $.tool.call({ tool: 'Skill', skill: 'review', agentId: 'a1' } as any)
  await step($, 'a1')
  expect(seen.steps[0]?.effort).toBe('high')
})

test('a subagent never gets Fable, even as topModel', { options: { topModel: 'fable' } }, async ($, on) => {
  const seen = engine(on)
  await $.agent.spawn({ ...SPAWN, prompt: 'Design the cache architecture.' })
  expect(seen.spawn).toBe('opus')
})

test('observe mode routes no subagent', { options: { mode: 'observe' } }, async ($, on) => {
  const seen = engine(on)
  await $.agent.spawn({ ...SPAWN })
  expect(seen.spawn).toBeUndefined()
})

test('a fork is never routed, even without model', async ($, on) => {
  const seen = engine(on)
  await $.agent.spawn({ ...SPAWN, subagentType: 'fork', fork: true })
  await step($, 'a1', 'claude-opus-5-5')
  expect(seen.spawn).toBeUndefined()
  expect(seen.steps[0]).toEqual({ model: 'claude-opus-5-5', effort: 'xhigh' })
})

test('each subagent routed for lack of a model is counted and logged', async ($, on) => {
  engine(on)
  const store: Record<string, unknown> = {}
  const logs: string[] = []
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => ((store[e.key] = e.value), { value: undefined }))
  on('ui.log', (_, e) => (logs.push(e.text), { value: undefined }))
  await $.agent.spawn({ ...SPAWN })
  await $.agent.spawn({ ...SPAWN, subagentType: 'Explore' })
  await $.agent.spawn({ ...SPAWN, model: 'opus' })
  expect(store.routedSubagents).toEqual({ total: 2, byModel: { sonnet: 1, haiku: 1 } })
  expect(logs.filter(line => line.includes('spawned without model')).length).toBe(2)
})
