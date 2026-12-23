# Changelog

## Unreleased

## [0.6.33] - 2026-12-24

### Added

- Load and run in current OMP ([#106](https://github.com/eiei114/pi-skill-shiori/issues/106)). The entrypoint imported `Text` from `@earendil-works/pi-tui`, which OMP no longer provides, so OMP rejected the package before any tool, command, or hook registered. Tool results now render through a small rows object in `src/text-rows.ts` that both hosts draw, with its own word wrapping, and the `@earendil-works/pi-tui` peer dependency is gone.
- Handle OMP's system prompt in `before_agent_start`. OMP passes a list of prompt blocks where Pi passes one string, which would have made catalog suppression throw. The list shape is kept, candidates are added as a last block, and Zero-Catalog Mode recognizes OMP's `<skills>` listing. Handling of Pi's string prompt is unchanged.
- Document OMP install, skill folders, and what was checked in README and `docs/usage.md`.

## [0.6.32] - 2026-12-23

### Changed

- Bump the dev/test Pi SDK pins (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) from `1.8.0` to `1.10.0` and regenerate the curated Pi SDK smoke report against the new host. Dev-dependency and verification-report change only; no shipped source change.

## [0.6.31] - 2026-12-08

### Changed

- Refresh the `ROADMAP.md` status lines against the shipped `0.6.x` feature set. The Direction section no longer claims `0.3.x` is the working release, the README status-badge item is ticked in the template compliance checklist to match the Month 1 table (`done`), Month 3 #6 timing instrumentation is marked done and names the release it shipped in (`0.6.13`) — the release that added `measureTiming()`/`formatTimingSummary()` to `/shiori:stats` — and the SHA-pinning note names the floating ref actually in use (`@v7`, not `@v4`). The genuinely open items (Month 1 #3 SHA pinning, Month 2 #4 boundary hardening, Month 3 #7 design-blocked startup index strategy) keep their status. Docs-only; no source, test, or workflow change.

## [0.6.30] - 2026-12-07

### Fixed

- Refresh the skill index when a `SKILL.md` body changes, not only when its path changes. `computeInventoryFingerprint` hashed the discovered file names per root (`<root>:<path>,…`), so editing an existing `SKILL.md` in place — a new `name`, a new `description`, trigger text added to the policy body — left the fingerprint identical, `isInventoryStale` returned `false`, `ensureIndex` kept the index it already held, and the FTS index served the previous wording for the rest of the session until `/shiori:reload` or a Pi restart. That is the opposite of what `docs/usage.md` promised ("avoids stale search results after local skill edits without restarting Pi"). Each entry now carries the file's `mtimeMs` and `size` next to its path (`<root>:<path>:<mtimeMs>:<size>,…`), so a content rewrite moves at least one of the two while an unchanged tree keeps fingerprinting identically and auto-refresh does not thrash. The rescan stays a shallow walk: one `stat` per discovered `SKILL.md`, no body read, and file contents are still never hashed. `ensureIndex`, `refreshSkillInventory` and the `autoRefreshOnChange: false` opt-out are unchanged. `docs/usage.md` states what the fingerprint observes and names the `stat` cost next to the existing per-turn cost paragraph. Tests cover the in-place rewrite (fingerprint changes, `isInventoryStale` returns `true`, the rebuilt index carries the edited description), fingerprint stability across two consecutive calls on an unchanged tree, and a removed skill file.

## [0.6.29] - 2026-12-07

### Fixed

- Quote hyphenated FTS terms so a skill name with a hyphen still matches. `buildFtsQuery` joined bare terms with `OR`, and FTS5 reads a bare `-` inside a MATCH expression as a column filter, so any hyphenated term (`git-delegate*`, `skill-shiori*`) raised instead of matching; `SkillIndex.search` swallowed the error and the whole query lost its FTS hits, silently degrading prompts like "review the git-delegate output" to the non-FTS scoring pool. Each term is now emitted as a quoted phrase with the prefix star outside the quotes (`"git-delegate"*`), keeping the existing `"` / `'` / `*` stripping inside the quoted form, so punctuation is treated literally and one hyphenated term can no longer empty the FTS result for the clean terms beside it. `extractSearchTerms` (2-character minimum, Japanese splitting) is unchanged. Tests cover hyphen, dot, `+`, `#`, leading-hyphen and mixed clean/hyphenated queries against `buildFtsQuery`, plus real `buildSkillIndex` indexes over temp vaults asserting `index.search` returns the hyphenated skill and keeps clean-term hits in mixed queries.

## [0.6.28] - 2026-12-05

### Changed

- Stop emitting the inert `skills.<name>.path` field in the `/shiori:bootstrap` policy draft. `renderGeneratedPolicy` wrote one `path:` line per discovered skill, but nothing in retrieval, discovery, indexing or always-visible handling reads `SkillPolicy.path` — selection is by skill name only — so a user who copied the draft across got a condition that has no effect while the draft implied it disambiguated same-named skills. The draft now carries only fields the runtime honours (`zeroCatalog`, `defaults`, `candidateInjection`, `alwaysVisible`, per-skill `activation` and `triggers`), and a hand-written policy that sets `skills.<name>.path` gets one `policyWarnings` entry (`skills.<name>.path: not supported yet; the skill name alone selects the skill`) in `/shiori:doctor` and `/shiori:stats`, the same pattern used for rejected policy values. `docs/usage.md` states what a `path` condition does today and points at the separate follow-up for real path-based disambiguation, which is not implemented here. Tests cover the draft content and the warning.

## [0.6.27] - 2026-12-04

### Fixed

- Create the project `.pi/` directory before `/shiori:bootstrap` writes its draft. The handler called `writeFile` on `<cwd>/.pi/skill-shiori.generated.yml` directly, and `writeFile` does not create parent directories, so a project with no `.pi/` yet rejected with the raw `ENOENT: no such file or directory, open '<cwd>/.pi/skill-shiori.generated.yml'` — the state README "Quick start" produces when step 4 runs before step 2, and the state any project is in when `buildSkillIndex` falls back to `token-match` without creating `.pi/cache/skill-shiori`. The handler now `mkdir`s the draft's parent with `{ recursive: true }` (the shape `pi-skill-playbook`'s `writeJsonFile` uses) and runs inside a `try` that notifies `Pi Skill Shiori: bootstrap failed; no draft written — <reason>` as a warning, so an unwritable target degrades like the other Shiori handlers instead of surfacing a filesystem stack and ending the command. The success path still writes `<cwd>/.pi/skill-shiori.generated.yml` and notifies `Generated <path>`; `renderGeneratedPolicy`, policy-loading precedence and `/shiori:reload` are unchanged. Tests cover a temp cwd whose `.pi/` is missing (complete draft, no raw fs error text) and a draft target that cannot be written, and README plus `docs/usage.md` state that bootstrap creates `.pi/` when the project has none.

## [0.6.26] - 2026-12-04

### Added

- Name the inventory roots that contributed no indexed skill in `/shiori:doctor`. `formatInventoryRoots` already rendered a configured-but-empty root as `<path> (0 skills)`, so the failure `docs/usage.md` points users at — an `inventory.roots` entry that exists but holds no `SKILL.md`, or `~/.pi/agent/skills` on a machine that keeps skills elsewhere — read like a healthy inventory spread over several roots and had to be spotted by counting entries by eye. `formatEmptyInventoryRoots` now adds one `empty roots: <path> (0 skills), …` line under the `inventoryRoots:` list and returns nothing when every root contributes at least one skill, so the healthy case prints no extra line. `formatInventoryRoots` keeps its existing `root (N skills)` list output for doc examples and manual parsers, and `/shiori:stats` is unchanged because it does not print roots. `countSkillsByRoot` and both formatters gained direct tests, and `docs/usage.md` documents the new line next to the inventory-roots guidance.

## [0.6.25] - 2026-12-04

### Fixed

- Keep recommendation loading alive when one `SKILL.md` cannot be read. `loadRecommendedSkills` awaited a bare `readFile` per candidate with no guard, so a skill deleted or chmod-ed between indexing and loading (`ENOENT`, `EACCES`, `EISDIR`) rejected the whole `shiori_recommend` tool call and `/shiori:recommend` command instead of returning the readable matches. Unreadable candidates are now skipped and reported through the returned `skipped` list (`name`, `path`, short `reason` such as the error code), the existing summary gains one `Skipped N unreadable skill(s): …` line without file contents or stack traces, and the tool `details` carry the skipped entries. `loadSkillContent` is unchanged, so the explicit `shiori_load_skill` path still fails loudly for the one requested skill. When every match is unreadable the follow-up message says the matches could not be read instead of claiming no skills matched, and the `shiori_recommend` result view reports the skipped count collapsed and names them expanded.

## [0.6.24] - 2026-12-03

### Fixed

- Keep the previous skill index open when an inventory refresh fails. `refreshSkillInventory` closed the previous index before it discovered skills, so a scan that rejected (a skill root removed or unreadable between refreshes, `ENOTDIR`, permissions, an FTS cache directory that cannot be created) left the module holding an index whose SQLite handle was gone. `ensureIndex()` then saw an unchanged policy signature and fingerprint, returned that closed index, and every `search()` swallowed the `database is not open` error, so `/shiori:recommend` and `before_agent_start` injection silently reported "No matching skills" until `/shiori:reload`. The previous index is now closed only after the replacement is built, and a failed refresh keeps the live index and fingerprint, warns once per session through `ctx.ui.notify` (`Pi Skill Shiori: inventory refresh failed; keeping the previous index — …`), and re-arms the warning after the next successful refresh. `session_shutdown` remains the only place that closes an index without a replacement.

## [0.6.23] - 2026-12-03

### Fixed

- Validate `zeroCatalog.enabled` as a YAML boolean while loading the policy. A non-boolean value such as a quoted `"false"`, `[]`, or `0` used to be truthy-coerced, which enabled catalog suppression against what the policy file said and reported nothing. Rejected values now fall back to the built-in `false` with a `zeroCatalog.enabled: expected a YAML boolean, got …; using false` entry under `policyWarnings` in `/shiori:doctor` and `/shiori:stats`, and `docs/usage.md` lists the field among the validated policy values.

## [0.6.22] - 2026-11-21

### Added

- Report when the loaded extension source differs from disk in `/shiori:doctor` and `/shiori:stats`; restart Pi to load changed extension code.

## [0.6.21] - 2026-11-17

### Changed

- Parse `SKILL.md` frontmatter that carries a UTF-8 BOM or CRLF line endings. `readSkillRecord` now normalises the file text before matching, so a BOM-prefixed file no longer loses its `name`/`description` to a directory-name and body-paragraph fallback, and no `\r` or BOM characters leak into `SkillRecord.name`/`description`. The frontmatter split moved into the exported `parseSkillFrontmatter` helper, which also tolerates trailing spaces or tabs after the fence and accepts an empty frontmatter block.
## [0.6.20] - 2026-11-15

### Changed

- Validate policy values while loading `skill-shiori.yml`: out-of-range `candidateInjection.maxCandidates`/`minScore`, unknown `activation` values, and non-mapping `skills` entries now fall back to defaults instead of flowing into retrieval, and the rejected fields are reported under `policyWarnings` in `/shiori:doctor` and `/shiori:stats`.
- Validate the list-valued fields the same way: `skills.<name>.triggers.include`/`exclude`, `alwaysVisible`, and `inventory.roots` must be lists of strings. A single string or a non-string entry is dropped with a field-path warning instead of reaching retrieval, where it previously threw a `TypeError` from `before_agent_start` (`includes.find`, `input.toLowerCase`) or silently replaced the always-visible allowlist.
- Name the policy file path in YAML syntax errors.

## [0.6.19] - 2026-11-07

### Changed

- Pin the Pi SDK development and smoke-test dependencies to 1.5.0 and align the direct TypeBox dependency with the SDK's 1.3.27 pin.
- Add an actual Pi SDK host integration test that calls the TypeBox-backed `shiori_recommend` and `shiori_load_skill` tools through Pi with valid and missing arguments.

## [0.6.18] - 2026-11-02

### Changed

- Share one UTF-8 skill-body loader between recommendation and explicit skill loading.

## [0.6.17] - 2026-10-24

### Changed

- Tokenize each retrieval query once and reuse its tokens while scoring skills.

## [0.6.16] - 2026-10-17

### Changed

- Share the retrieval-index contract between standard and expanded retrieval.

## [0.6.15] - 2026-10-16

### Changed

- Pin Pi SDK development and smoke-test dependencies to 1.2.0 and guard user-only prompt handling for the new `before_agent_start` message union.

## [0.6.14] - 2026-10-12

### Changed

- Pin the Pi SDK development and smoke-test dependencies to 1.1.0.
- Standardize the documentation directory to lowercase so the Pi SDK smoke report is available at `docs/verification/pi-sdk-smoke.json` on case-sensitive hosts.

## [0.6.13] - 2026-10-05

### Added

- Add session-local `/shiori:stats` timing diagnostics for inventory refresh and skill retrieval, with additive JSON counters and no prompt, skill-body, or cross-session analytics storage.

## [0.6.12] - 2026-09-30

### Changed

- Update `@earendil-works/pi-*` dependencies to `0.99.1`.

## [0.6.11] - 2026-09-21

### Fixed

- Rank curated trigger matches ahead of heuristic description matches when enforcing candidate limits. Derived single-token query variants can score a perfect `1.00` from substring matches while trigger matches are fixed at `0.95`, so a genuine trigger match could be dropped by the candidate cap. The same ordering now applies at both cap sites, because the per-variant cap runs before expanded retrieval merges variants and a match dropped there can never be restored.
- Apply the original query's `exclude` triggers across merged variants in expanded retrieval. A derived single-token variant could drop the context that made an exclude match (`do not use auth` becomes `auth`), which reintroduced an excluded skill.

## [0.6.10] - 2026-09-21

### Fixed

- Prune stale `.pi/cache/skill-shiori/index-*.sqlite` databases. Every index rebuild wrote a new `index-<pid>-<ts>.sqlite` file and never removed the older ones, so a long-lived vault accumulated hundreds of files (336 files / 33 MB in the local vault). Rebuilds now delete databases older than a one hour grace window; the live database, recent files, and locked files are left in place.

## [0.6.9] - 2026-08-22

### Changed

- Merge the 2026-08-22 managed OSS dependency and maintenance PR batch.

## [0.6.8] - 2026-08-04

### Changed

- Bump package version for the Discord release webhook verification.
- Add dotfield.xyz Discord community badge to README.

## [0.6.7] - 2026-07-20

### Changed

- Bump package version to `0.6.7` for the next patch release.
- Add Buy Me a Coffee sponsor button to README and native GitHub funding link via `.github/FUNDING.yml`.

## [0.6.6] - 2026-07-07

### Fixed

- Stopped duplicate npm publish attempts caused by `publish.yml` running once on `main` push and again from the tag-dispatch path in auto-release.
- Kept the auto-release → tag-specific `workflow_dispatch` publish path while removing the redundant `main`/release-triggered publish path.

## [0.6.5] - 2026-07-07

### Fixed

- Aligned npm publish and auto-release GitHub Actions with the standard managed OSS workflow so version bumps on `main` create a tag/release and dispatch the publish workflow reliably.
- Hardened publish-version detection so already-published versions skip cleanly while unexpected npm lookup failures still fail the workflow.

### Changed

- Updated release automation to the shared workflow pattern used by other managed OSS repos.

## [0.6.4] - 2026-07-07

### Fixed

- Rebuild the Shiori inventory when the effective policy source or policy contents change mid-session, so `/shiori:doctor` and runtime behavior stay aligned after adding or updating a global policy file.
- Add a regression test covering a global policy file appearing after session start.

All notable changes to this project will be documented in this file.

This project follows semantic versioning.

## [0.6.2] - 2026-07-02

### Fixed

- Expanded retrieval (`retrieveCandidatesExpanded`) now preserves `[trigger]` badges when query variants also score the skill higher via description tokens.

### Changed

- `docs/recommendation-surface.md` documents the dogfood review outcome and recommendation to keep badges on default surfaces.

## [0.6.1] - 2026-07-01

### Changed

- README aligned with Pi OSS minimal-docs policy: badges, required entrypoint sections, Quick start, Package contents, Links.
- Detailed configuration and operational notes moved to `docs/usage.md`.
- README install examples and status text updated to match package version `0.6.1`.

## [0.6.0] - 2026-06-29

### Added

- Bounded recommendation reason badges (`[trigger]`, `[description]`, `[low match]`) on recommended skills in auto-inject, `/shiori:recommend`, and `shiori_recommend` surfaces.
- `docs/recommendation-surface.md` describing badge vocabulary, a multi-skill example, and how badges relate to Always Visible Skill policy and recommendation metrics.
- Tests for reason present, absent, low-confidence, and badge formatting.

### Changed

- Candidate summaries use compact badges instead of freeform `Why:` lines in the default Shiori surfaces.

## [0.5.0] - 2026-06-28

### Added

- Vault-wide skill inventory: Shiori indexes skills from project `.pi/skills`, `.agents/skills`, the user-global `~/.pi/agent/skills` root, and optional policy `inventory.roots`.
- Automatic inventory refresh when skill files change under any indexed root (enabled by default; disable with `inventory.autoRefreshOnChange: false`).
- `/shiori:doctor` now lists indexed roots with per-root skill counts and auto-refresh status.
- `/shiori:stats` counters for manual and automatic inventory refreshes.
- Tests for multi-root discovery, refresh after local changes, and policy-aware retrieval.

### Changed

- `/shiori:reload` rebuilds the vault-wide inventory and SQLite FTS index instead of relying on the session-start snapshot only.

## [0.4.0] - 2026-06-28

### Added

- Always Visible Skill policy: Zero-Catalog Mode now keeps only `alwaysVisible` allowlisted skills in the Skill Catalog instead of hiding every entry.
- Diagnostics for missing or duplicate `alwaysVisible` policy entries in `/shiori:doctor` and one-time runtime warnings for missing skills.
- Tests for visible, missing, duplicate, and markdown catalog filtering cases.

### Changed

- `alwaysVisible` policy entries are normalized to a deduplicated allowlist at load time.

## [0.3.2] - 2026-06-24

### Added

- `ROADMAP.md` with maintenance-first phased goals (Month 1–3), template compliance checklist, and maintenance schedule.
- README links to `ROADMAP.md`.
- npm package `files` now includes `ROADMAP.md`.

## [0.3.1] - 2026-06-19

### Added

- `SECURITY.md` with vulnerability reporting guidance and Pi package security notes.
- `CHANGELOG.md` for version history.

### Changed

- README links to `SECURITY.md` and `CHANGELOG.md`.
- npm package files now include `SECURITY.md` and `CHANGELOG.md`.

## [0.3.0] - 2026-06-08

### Changed

- Shiori slash commands use UI flows for doctor, bootstrap, reload, recommend, and stats.

## [0.2.1] - 2026-06-02

### Changed

- Patch release after the recommendation flow updates in `0.2.0`.

## [0.2.0] - 2026-06-02

### Added

- Recommendation-first `/shiori:recommend` flow with query expansion and agent task queuing.
- Pre-loading of multiple recommended skills in one agent turn.
- Planning-intent handling that returns a dev-plan intake template without dumping skill bodies.

### Fixed

- Skill retrieval for block descriptions and Japanese queries.

### Changed

- README install snippets aligned with the published package version.

## [0.1.1] - 2026-05-26

### Added

- npm publish workflow and auto-release on merge to `main`.
- npm publish commands and unpinned install examples in README.

## [0.1.0] - 2026-05-24

### Added

- Initial Pi Skill Shiori release.
- Zero-Catalog mode, policy-based retrieval, SQLite FTS indexing, and on-demand `shiori_load_skill` tool.
