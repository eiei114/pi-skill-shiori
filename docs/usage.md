# Usage

Detailed configuration and operational notes for Pi Skill Shiori. For install and quick start, see [README](../README.md).

## Requirements

- Pi Coding Agent with package support, or OMP (see [Using Shiori in OMP](#using-shiori-in-omp))
- Node.js `>=22.5`
- `npm`

Pi core packages are peer dependencies and should be supplied by the Pi runtime:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-coding-agent`
- `typebox`

## Using Shiori in OMP

Install with `omp plugin install pi-skill-shiori`. The policy file, commands, and tools are the same as in Pi. Differences:

- **Skill folders**: Shiori scans the roots listed below, not OMP's own folders. Add those you use, for example:

  ```yaml
  inventory:
    roots:
      - .omp/skills
      - /absolute/path/to/home/.omp/agent/skills
  ```

  Do this before you turn on Zero-Catalog Mode. It hides every skill OMP lists, including skills Shiori has not indexed, except those named in `alwaysVisible`.
- **Zero-Catalog Mode**: Shiori recognizes OMP's `<skills>` listing by the `skill://<name>` instruction line above it. A `<skills>` block without that line is left alone. Pi's catalog formats, such as `<available_skills>`, are recognized in OMP prompts too.
- **Prompt blocks**: OMP passes the system prompt as a list of blocks. Shiori keeps the list and adds its candidates as a last block. If any block has a catalog whose boundary is unclear, no block is changed.

CI does not run OMP. Support was checked by hand with OMP `19.8.12`.

## Vault-wide skill inventory

Shiori builds a searchable inventory from these roots (in discovery order; first match wins on duplicate skill names):

| Root | Scope |
|---|---|
| `<cwd>/.pi/skills` | Project-local Pi skills |
| `<cwd>/.agents/skills` | Project-local Agent skills |
| `~/.pi/agent/skills` | User-global Pi agent skills |
| `inventory.roots` entries | Optional extra roots (relative to `<cwd>` or absolute) |

`/shiori:doctor` lists every root as `<path> (N skills)` and, when one or more of them contributed no indexed skill, adds one extra line naming them:

```text
inventoryRoots:
  - /repo/.pi/skills (4 skills)
  - /repo/custom-skills (0 skills)
  empty roots: /repo/custom-skills (0 skills)
```

An empty root usually means the path exists but holds no `SKILL.md` — a mistyped `inventory.roots` entry, or `~/.pi/agent/skills` on a machine that keeps skills elsewhere. Nothing extra is printed when every root contributes at least one skill.

Refresh behavior:

- **Session start** builds the initial inventory and SQLite FTS index.
- **Auto-refresh** (default) rescans roots before retrieval and rebuilds the FTS index when the inventory fingerprint changes. The fingerprint observes each `SKILL.md` path together with its `mtimeMs` and `size`, so an in-place body edit (a new `name`, `description`, or trigger text) refreshes the index just like an added or removed skill file does. The rescan stays a directory walk plus one `stat` per discovered `SKILL.md`; no skill body is read.
- **Manual refresh** via `/shiori:reload` always rebuilds the inventory and FTS index immediately.
- **Failed refresh** keeps the previous index usable. If discovery or fingerprinting rejects (a skill root removed or unreadable between scans, `ENOTDIR`, permissions), Shiori keeps the current inventory and reports `Pi Skill Shiori: inventory refresh failed; keeping the previous index — <message>` once per session through the Pi warning channel; a later successful refresh re-arms the warning. Closing an index without a replacement happens only at session shutdown.
- **Unreadable skill body** is skipped, not fatal. When a candidate `SKILL.md` cannot be read at load time (`ENOENT`, `EACCES`, `EISDIR`, for example a skill deleted or chmod-ed mid-session), `shiori_recommend` and `/shiori:recommend` still return the readable matches and add one `Skipped N unreadable skill(s): <name> (<reason>)` line to the summary; the reason is a short error code, never file contents or a stack trace. `shiori_load_skill` is unchanged: the explicitly requested skill still fails loudly.
- Disable auto-refresh when you prefer a fixed snapshot:

```yaml
inventory:
  autoRefreshOnChange: false
  roots:
    - custom-skills
```

Cost/latency trade-offs:

- Auto-refresh adds a shallow filesystem walk plus one `stat` per discovered `SKILL.md` on each agent turn while enabled; no file body is read. It avoids stale search results after local skill edits without restarting Pi. That `stat` cost scales with the number of skill files rather than their size, so `autoRefreshOnChange: false` remains the escape hatch for very large vaults.
- A full refresh rebuilds the SQLite FTS database and scales with total indexed skills and description length. Large vaults with many roots may prefer `autoRefreshOnChange: false` plus explicit `/shiori:reload` after bulk imports.
- Search stays description-first and policy-aware: only `triggerable` skills become candidates, with FTS ranking over names, descriptions, and policy triggers.

## Configure

Create `.pi/skill-shiori.yml` in the project where Pi runs.

Shiori also supports a user-global policy at `~/.pi/agent/skill-shiori.yml`. Policy resolution order is:

1. Project policy: `<cwd>/.pi/skill-shiori.yml`
2. User-global policy: `~/.pi/agent/skill-shiori.yml`
3. Built-in defaults

Use the user-global policy for personal defaults that should apply across projects, such as enabling Zero-Catalog Mode everywhere. Use a project policy when a workspace needs different trigger rules, inventory roots, or catalog behavior; project policy always wins over user-global policy.

Minimal config:

```yaml
zeroCatalog:
  enabled: true

defaults:
  activation: explicit

candidateInjection:
  maxCandidates: 3
  minScore: 0.62

alwaysVisible:
  - pi-skill-shiori

skills:
  reddit-research:
    activation: triggerable
    triggers:
      include:
        - Reddit
        - Redditで調べて
        - reputation on Reddit
      exclude: []
```

Policy rules:

- `defaults.activation: explicit` is the safe default. Unlisted skills are not auto-candidates.
- `activation: triggerable` allows Shiori to recommend the skill for matching requests.
- `alwaysVisible` lists skills that should remain visible in the Skill Catalog during Zero-Catalog Mode. Use this for a tiny safety-critical allowlist instead of broad trigger rules.
- Missing `alwaysVisible` entries are reported by `/shiori:doctor` and warned once per session when Zero-Catalog Mode runs.
- `candidateInjection.maxCandidates` limits how many suggestions enter the prompt. Accepted values are integers `0`-`10`.
- `candidateInjection.minScore` drops weak matches. Accepted values are numbers `0`-`1`.
- `skills.<name>.path` does nothing today: selection is by skill name only, and a `path` condition cannot disambiguate same-named skills yet. A policy that sets it gets a `policyWarnings` entry (`skills.<name>.path: not supported yet; the skill name alone selects the skill`) in `/shiori:doctor` and `/shiori:stats`, and the `/shiori:bootstrap` draft no longer emits the field. Real path-based disambiguation for duplicate skill names is tracked as a separate follow-up issue; until it lands, leave `path` out of hand-written policies.

Invalid policy values never crash a session. `zeroCatalog.enabled`, `maxCandidates`, `minScore`, `activation`, `skills`, `triggers.include`/`triggers.exclude`, `alwaysVisible`, and `inventory.roots` are validated while the policy loads: a rejected value falls back to its built-in default (or is dropped for a single skill or trigger list) and `/shiori:doctor` plus `/shiori:stats` list the reason and the fallback value under `policyWarnings`. A value that is not the documented shape (for example a single string where a list of strings belongs) is dropped and reported the same way, so retrieval never receives the wrong type. A YAML syntax error still fails the load, and the error message names the policy file so the typo is easy to find.

Generate a starter policy from discovered skills:

```text
/shiori:bootstrap
```

This writes `.pi/skill-shiori.generated.yml` next to your project policy, creating `.pi/` when your project does not have one yet. Review the draft, copy the sections you want into `.pi/skill-shiori.yml`, then run `/shiori:reload`. When the draft cannot be written at all, `/shiori:bootstrap` reports the reason as a warning and keeps the session running instead of failing with a raw filesystem error.

## Suppression statuses

`/shiori:doctor` reports the last suppression result:

| Status | Meaning |
|---|---|
| `disabled` | `zeroCatalog.enabled` is false. |
| `not-needed` | No normal Skill Catalog marker was present in that turn's prompt, so nothing needed deletion. |
| `suppressed` | Shiori recognized and removed the normal Skill Catalog for that turn. |
| `failed-pattern-not-found` | A catalog-like marker existed, but Shiori could not safely identify its boundary. Prompt left unchanged. |

`not-needed` is not an error. It often means Pi or another configuration already avoided injecting the normal catalog.

## Retrieval backend

Shiori prefers `sqlite-fts` using Node's built-in `node:sqlite` and FTS5. If that is unavailable, it falls back to `token-match`.

Check backend:

```text
/shiori:doctor
```

Example:

```text
retrievalBackend: sqlite-fts
code: prompt-boundary-v3
```

## Recommendation feedback metrics

`/shiori:stats` includes session-local recommendation feedback so operators can tune trigger rules from real outcomes instead of guesswork.

Recorded (bounded, in-memory for the current Pi session):

- recommendation offers and candidate slot counts per source (`auto-inject`, `command`, `tool`)
- load follow-through when recommended skills are pre-loaded or later loaded via `shiori_load_skill`
- abandoned recommendation flows (candidates shown but not loaded, e.g. review-only mode)
- zero-candidate queries (obvious misses)
- per-skill offered/loaded tallies (up to 50 skill names, oldest entries dropped first)

Not recorded:

- user prompts, task descriptions, or transcript bodies
- skill `SKILL.md` contents
- filesystem paths beyond skill names already visible in policy/inventory

Retention boundary:

- counters reset when the Pi session ends
- no disk persistence or cross-session analytics in this slice
- inspect the compact summary at the top of `/shiori:stats`, with full JSON below

Example summary line:

```text
Recommendation feedback (session-local, no prompts stored)
offers: 4 | candidate slots: 7 | loaded: 3
abandoned: 1 | zero-candidate queries: 2 | follow-through: 42.9%
auto-inject: offers=2, loaded=1, zeroHits=1
command: offers=1, loaded=2, zeroHits=1
top skills: auth-helper(1/2), deploy-kit(1/1)
```

## Timing diagnostics

Run `/shiori:stats` to see a compact timing line alongside the existing recommendation feedback summary. The line separates inventory refresh cost from retrieval cost; the JSON payload exposes the same machine-readable counters under `timing.inventoryRefresh` and `timing.retrieval`:

- `count` — successful operations recorded in the current session
- `lastMs` — duration of the most recent successful operation
- `totalMs` — cumulative duration of successful operations
- `maxMs` — longest successful operation

Inventory refresh timing covers the successful session-start, manual `/shiori:reload`, and automatic refresh rebuilds. Retrieval timing covers successful auto-injection, `shiori_recommend`, and `/shiori:recommend` retrievals. These are in-memory, session-local diagnostics: Shiori does not store prompt text, full queries, skill bodies, or cross-session analytics.

## Agent tools

Shiori registers two tools the agent can call after candidates appear:

```ts
// Discover matching skills for a natural-language task (may pre-load multiple bodies)
shiori_recommend({ task: "browser scraping screenshot" })

// Load one selected skill body after a candidate matches
shiori_load_skill({ skill: "reddit-research" })
```

`shiori_recommend` returns compact summaries and may pre-load matching `SKILL.md` bodies. The Pi UI shows a collapsed result like `✓ Shiori playwright-cli [trigger], gstack-browse [description]`.

`shiori_load_skill` loads one skill by name. The Pi UI shows a compact result like `✓ Loaded reddit-research (6.3KB)`.

See [Recommendation surface](recommendation-surface.md) for badge vocabulary and multi-skill examples.

## Related docs

- [Recommendation surface](recommendation-surface.md) — reason badges, Always Visible policy, and metrics interplay
