# model-router

Claude Code mod that picks the model and effort for each prompt you send, keeps
the effort each skill imposes, and shows the model that really answered.

## Install

```
/plugin marketplace add WBLD4A/model-router
/plugin install model-router@model-router
```

## What it does

- **Per prompt**: any code modification, design, architecture, security or long
  prompt goes to the `topModel` option (default `opus`)/high, except:
  - Git, CI and PR housekeeping (merge, conflicts, rebase, CI, commit, push,
    PR, archive...) in a short prompt that builds nothing new (no implement,
    add, create, feature or bug) goes to `sonnet`/medium;
  - a very small change (typo, rename, one line, label...) goes to `sonnet`/low.
  A short lookup goes to `haiku`/low, anything else to `sonnet`/medium. A
  short follow-up ("oui", "go", "Oui, archiver") keeps the previous turn's route.
- **Each prompt on its own**: no prompt pins the conversation to a model, so a
  merge after an Opus implementation goes back to Sonnet. A compaction summary
  keeps the previous route, and a brief handed to a new session is not routed
  to `topModel` just for its length.
- **Skills**: once a skill loads, the `effort:` (and `model:`, if any) of its
  `SKILL.md` frontmatter wins for the rest of the turn. The router reads that
  file itself when the Skill tool is called or a `/skill` command is typed,
  from the project's `.claude/skills` then the user's: it does not rely on the
  `skill.prompt` event, which a managed plugin may send past user mods. A skill
  found only inside a plugin keeps the prompt's route.
- **Subagents**: one whose Agent call names a `model` keeps it, effort
  included. One spawned without `model` would inherit the session's model
  (often Opus), so the router routes its brief instead:
  - the `Explore` agent, or a short lookup, goes to `haiku`/low;
  - the `Plan` agent, or design, architecture, security and the like in the
    task's description or the brief's first 600 characters, goes to
    `topModel`/high (never Fable);
  - anything else, code edits included, goes to `sonnet`/medium. A brief is
    never hard for its length alone.

  The router tells explicit from inherited through the `agent.spawn` event,
  whose `model` is the Agent tool's own parameter as given (undefined when the
  call named none). It sets the model there, then the effort on each request of
  that subagent; a skill the subagent loads keeps its own `effort:` (and
  `model:`). Left alone: forks (they always inherit), resumed agents, a session
  with `CLAUDE_CODE_SUBAGENT_MODEL` set, an agent type whose definition
  (`.claude/agents/<name>.md`, project then user) has a `model:` (`inherit`
  included), and a plugin's agent whose definition the router cannot read. A
  definition's `effort:` without `model:` is kept. `observe` mode routes none.

  Each subagent routed for lack of a model is logged (`model-router: subagent
  … spawned without model, routed to …; N so far`) and counted across
  sessions in the mod's store under `routedSubagents` (`{ total, byModel }`),
  so the misses left stay measurable.
- **Fable** is never chosen automatically, even as `topModel`; a session you put
  on Fable yourself is left alone.
- **Status**: after each model call the status line shows
  `🔵 Sonnet 5.5 · Moyen`: a dot per family (🟢 Haiku, 🔵 Sonnet, 🟣 Opus,
  🟠 Fable), then the model the API reports and the effort. The footer draws
  plain text only, so a dot is the only color available there.

The app's own model picker is not changed: the route applies per request, and
the picker keeps showing the session's setting. Switching models between turns
loses the prompt cache of the previous model.

## Options

| Option | Values | Default |
| --- | --- | --- |
| `mode` | `auto` routes; `observe` only shows the model that answered | `auto` |
| `topModel` | alias or id for hard prompts | `opus` |

The rules live in `hooks/rules.ts`; tests run with `claude plugin test .`.

## License

MIT
