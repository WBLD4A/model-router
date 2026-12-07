import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Effort, Route } from '../types'
import { asEffort, modelDot, prettyEffort, prettyModel, route, routeSubagent, safeTop } from './rules.ts'
import { agentFiles, frontmatterOf, skillFiles } from './skills.ts'

type Skill = { name: string; effort?: Effort; model?: string }

/** How many subagents' plans and skills are kept; the oldest go first. */
const KEPT = 200

const keep = <V,>(map: Map<string, V>, key: string, value: V): void => {
  map.delete(key)
  map.set(key, value)
  while (map.size > KEPT) map.delete(map.keys().next().value as string)
}

const last = atom({ plugin: 'model-router', key: 'last' } as const, null)

type Options = { mode?: string; topModel?: string }

const isFable = (id: string): boolean => /fable/i.test(id)

export const register: Register = (on, options) => {
  const { mode = 'auto', topModel: wanted = 'opus' } = (options ?? {}) as Options
  const topModel = safeTop(wanted)

  // The current turn's plan; reset by each prompt the person sends.
  let planned: Route | null = null
  let skill: Skill | null = null

  // Subagents this mod routed, by agent id; a plan waits under its brief until
  // the subagent's first `turn.start` names the agent. Each one's own skill.
  const routed = new Map<string, Route>()
  const pending = new Map<string, Route>()
  const agentSkills = new Map<string, Skill>()

  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta) return next(e)

    skill = null
    if (e.command) {
      try {
        skill = await skillOf($, e.command.name)
      } catch {
        // Not a skill, or unreadable: the prompt's route applies.
      }
    }
    if (mode !== 'auto') {
      planned = null
      return next(e)
    }

    const text = e.command ? e.command.args : e.text
    const previous = await read($, last)
    const next_ = route({
      text,
      hasAttachments: (e.attachments?.length ?? 0) > 0,
      previous,
      topModel,
    })
    planned = next_
    await update($, last, () => next_)

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : ((planned = null), next(e))))

  // Each skill keeps the effort (and model) its SKILL.md frontmatter imposes.
  // Read from the file on the Skill tool call, since a managed plugin may send
  // `skill.prompt` past user mods.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    try {
      const found = await skillOf($, e.skill)
      if (e.agentId === undefined) skill = found ?? skill
      else if (found && routed.has(e.agentId)) keep(agentSkills, e.agentId, found)
    } catch {
      // Routing just keeps the prompt's plan.
    }
    return next(e)
  })

  // A subagent spawned without `model` would inherit the session's (often the
  // top model): route its brief instead. `e.model` is the Agent tool's `model`
  // parameter as given, so undefined means nothing explicit was asked.
  on('agent.spawn', async ($, e, next) => {
    if (mode !== 'auto' || e.model !== undefined || e.fork || e.resume) return next(e)

    let plan: Route | null = null
    try {
      plan = await subagentPlan($, e, topModel)
    } catch {
      // Unreadable definition or environment: the spawn stays as asked.
    }
    if (!plan) return next(e)

    keep(pending, e.prompt, plan)
    const result = await next({ ...e, model: plan.model })
    if (result.agentId !== undefined) keep(routed, result.agentId, plan)
    else pending.delete(e.prompt)
    if (result.deny === undefined) await count($, e.subagentType, plan)
    return result
  })

  // The subagent's first turn carries its brief and, at last, its id.
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      const plan = pending.get(e.text)
      if (plan) {
        pending.delete(e.text)
        keep(routed, e.agentId, plan)
      }
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      // A subagent whose spawn named a model (or that this mod did not route)
      // keeps it; a routed one gets its plan's effort, or its skill's.
      const plan = routed.get(e.agentId)
      if (!plan) return yield* next(e)
      const own = agentSkills.get(e.agentId)
      const model = own?.model ?? e.model
      const effort = e.effort === undefined ? undefined : (own?.effort ?? plan.effort)
      return yield* next(effort === undefined ? { ...e, model } : { ...e, model, effort })
    }

    // A session the person put on Fable stays there: routing never touches it.
    const model = isFable(e.model) ? e.model : (skill?.model ?? planned?.model ?? e.model)
    const effort =
      e.effort === undefined ? undefined : (skill?.effort ?? planned?.effort ?? e.effort)

    const result = yield* next(
      effort === undefined ? { ...e, model } : { ...e, model, effort },
    )

    const answered = result.usage?.model ?? model
    const why = skill?.effort ? `skill ${skill.name}` : planned?.reason
    // Short on purpose: the footer cuts long text, and the effort comes first.
    $.ui.status(line(answered, prettyEffort(effort ?? e.effort), undefined))
    void why

    return result
  })

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(line(await $.session.model(), '', undefined))
    return result
  })
}

/** The skill's own effort and model, from its SKILL.md; null without one. */
const skillOf = async ($: EngineInterface, raw: string): Promise<Skill | null> => {
  const files = skillFiles(raw, await $.session.cwd(), await configDirOf($))
  for (const file of files) {
    if (!(await $.fs.exists(file))) continue
    const front = frontmatterOf(String(await $.fs.read(file)))
    return { name: raw.replace(/^\//, ''), effort: asEffort(front.effort), model: front.model }
  }
  return null
}

/**
 * The route of a subagent spawned without `model`, or null when something
 * else already decides its model: `CLAUDE_CODE_SUBAGENT_MODEL`, a `model:` in
 * the agent type's definition file (`inherit` included), or a plugin's agent
 * whose definition the router cannot read. A definition's `effort:` stays.
 */
const subagentPlan = async (
  $: EngineInterface,
  e: { prompt: string; description: string; subagentType: string; provider: { plugin: string } },
  topModel: string,
): Promise<Route | null> => {
  if (await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL')) return null

  const plan = routeSubagent({ ...e, topModel })
  for (const file of agentFiles(e.subagentType, await $.session.cwd(), await configDirOf($))) {
    if (!(await $.fs.exists(file))) continue
    const front = frontmatterOf(String(await $.fs.read(file)))
    if (front.model) return null
    const effort = asEffort(front.effort)
    return effort ? { ...plan, effort } : plan
  }
  return e.provider.plugin === 'engine' ? plan : null
}

/** Where the count of subagents routed for lack of a model is kept. */
const ROUTED_KEY = 'routedSubagents'

type RoutedCount = { total: number; byModel: Record<string, number> }

/**
 * Counts, across sessions, each subagent routed because its spawn named no
 * model, and logs one line: the misses left are measurable. Never fails the spawn.
 */
const count = async ($: EngineInterface, type: string, plan: Route): Promise<void> => {
  try {
    const stored = (await $.store.get(ROUTED_KEY)) as RoutedCount | undefined
    const next: RoutedCount = {
      total: (stored?.total ?? 0) + 1,
      byModel: { ...stored?.byModel, [plan.model]: (stored?.byModel?.[plan.model] ?? 0) + 1 },
    }
    await $.store.set(ROUTED_KEY, next)
    $.ui.log(`model-router: subagent ${type} spawned without model, routed to ${plan.model}/${plan.effort} (${plan.reason}); ${next.total} so far`)
  } catch {
    // Counting is best effort.
  }
}

const configDirOf = async ($: EngineInterface): Promise<string | undefined> => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home && `${home}/.claude`)
}

/** The desktop footer draws only text, so the family is a colored dot. */
const line = (model: string, effort: string, why: string | undefined): string =>
  [`${modelDot(model)} ${prettyModel(model)}`, effort, why && `(${why})`]
    .filter(Boolean)
    .join(' · ')
