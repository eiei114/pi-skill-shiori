import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  computeInventoryFingerprint,
  discoverSkills,
  discoverSkillsFromRoots,
  resolveVaultSkillRoots,
} from "../src/discovery.js";
import { loadPolicy } from "../src/policy.js";
import {
  countSkillsByRoot,
  formatEmptyInventoryRoots,
  formatInventoryRoots,
  isInventoryStale,
  refreshSkillInventory,
} from "../src/inventory.js";
import { retrieveCandidatesExpanded } from "../src/retrieval-expanded.js";

/**
 * Create an isolated vault fixture under the OS temp directory and remove it
 * when the test finishes. Fixtures used to be created under `homedir()` with no
 * cleanup, so every test run left six `shiori-vault-*` directories in the user
 * home folder.
 */
async function vaultFixture(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test("resolveVaultSkillRoots includes project, agents, and global roots", async (t) => {
  const cwd = await vaultFixture(t, "shiori-vault-roots-");
  const roots = resolveVaultSkillRoots(cwd);

  assert.ok(roots.some((root) => root.endsWith(join(".pi", "skills"))));
  assert.ok(roots.some((root) => root.endsWith(join(".agents", "skills"))));
  assert.ok(roots.some((root) => root.endsWith(join(".pi", "agent", "skills"))));
});

test("discoverSkills indexes skills from multiple vault-local roots with precedence", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-multi-");
  const piSkillDir = join(root, ".pi", "skills", "pi-only");
  const agentsSkillDir = join(root, ".agents", "skills", "agents-only");
  const extraSkillDir = join(root, "custom-skills", "extra-only");

  for (const [dir, name, description] of [
    [piSkillDir, "pi-only", "Skill from .pi/skills"],
    [agentsSkillDir, "agents-only", "Skill from .agents/skills"],
    [extraSkillDir, "extra-only", "Skill from custom root"],
  ]) {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
      "utf8",
    );
  }

  const policy = await loadPolicy(root);
  policy.inventory = { roots: ["custom-skills"] };
  const skills = await discoverSkills(root, policy);
  const names = skills.map((skill) => skill.name);

  // All test skills should be discovered (global root may contribute others).
  assert.ok(names.includes("agents-only"), "agents-only skill should be discovered");
  assert.ok(names.includes("extra-only"), "extra-only skill should be discovered");
  assert.ok(names.includes("pi-only"), "pi-only skill should be discovered");
  assert.equal(skills.find((skill) => skill.name === "pi-only")?.source, join(root, ".pi", "skills"));
  assert.equal(skills.find((skill) => skill.name === "agents-only")?.source, join(root, ".agents", "skills"));
  assert.equal(skills.find((skill) => skill.name === "extra-only")?.source, join(root, "custom-skills"));
});

test("refreshSkillInventory rebuilds after local skill changes", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-refresh-");
  const skillDir = join(root, ".pi", "skills", "first-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: first-skill\ndescription: Initial inventory\n---\n# First\n",
    "utf8",
  );

  const policy = await loadPolicy(root);
  const initial = await refreshSkillInventory(root, policy);
  assert.ok(initial.index.skills.some((skill) => skill.name === "first-skill"));

  const secondDir = join(root, ".agents", "skills", "second-skill");
  await mkdir(secondDir, { recursive: true });
  await writeFile(
    join(secondDir, "SKILL.md"),
    "---\nname: second-skill\ndescription: Added after startup\n---\n# Second\n",
    "utf8",
  );

  assert.equal(await isInventoryStale(root, policy, initial.fingerprint), true);

  const refreshed = await refreshSkillInventory(root, policy, initial.index);
  const names = refreshed.index.skills.map((skill) => skill.name);
  assert.ok(names.includes("first-skill"));
  assert.ok(names.includes("second-skill"));
  assert.notEqual(refreshed.fingerprint, initial.fingerprint);

  refreshed.index.close?.();
});

/**
 * Simulate a scan that rejects. Real failures come from a skill root that
 * becomes unreadable between refreshes (`EACCES`, `ENOTDIR`), which
 * `findSkillFiles` only surfaces for a user the kernel actually denies, so the
 * rejection is injected where the roots are read from the policy. The contract
 * under test is the same either way: the index being replaced stays open until
 * a replacement exists.
 */
function policyWithFailingScan(policy, message) {
  return {
    ...policy,
    inventory: {
      ...policy.inventory,
      get roots() {
        throw new Error(message);
      },
    },
  };
}

test("refreshSkillInventory keeps the previous index open when a scan fails", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-keep-open-");
  const skillDir = join(root, ".pi", "skills", "keep-open");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: keep-open\ndescription: Survives a failing inventory scan\n---\n# Keep Open\n",
    "utf8",
  );

  const policy = await loadPolicy(root);
  const { index } = await refreshSkillInventory(root, policy);
  assert.equal(index.retrievalBackend, "sqlite-fts", "fixture expects the SQLite backend");

  const closeCalls = [];
  const realClose = index.close.bind(index);
  index.close = () => {
    closeCalls.push("close");
    realClose();
  };
  const search = () => index.search("failing inventory scan", 5).map((skill) => skill.name);
  const hitsBefore = search();
  assert.ok(hitsBefore.includes("keep-open"), "the fixture skill is searchable before the failure");

  await assert.rejects(
    refreshSkillInventory(root, policyWithFailingScan(policy, "EACCES: permission denied, scandir"), index),
    /EACCES: permission denied, scandir/,
  );

  assert.deepEqual(closeCalls, [], "a failed refresh must not close the index it was replacing");
  // A closed SQLite handle makes search() swallow the error and return [].
  assert.deepEqual(search(), hitsBefore, "the kept index still returns its previous results");

  index.close();
});

test("refreshSkillInventory keeps a token-match index when a scan fails", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-token-match-");
  const skillDir = join(root, ".pi", "skills", "keep-open");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: keep-open\ndescription: fallback\n---\n", "utf8");
  // A regular file where the FTS cache directory belongs makes buildSkillIndex
  // fall back to token-match, whose close() is a no-op.
  await writeFile(join(root, ".pi", "cache"), "not a directory\n", "utf8");

  const policy = await loadPolicy(root);
  const { index } = await refreshSkillInventory(root, policy);
  assert.equal(index.retrievalBackend, "token-match");

  let closeCalls = 0;
  index.close = () => {
    closeCalls += 1;
  };

  await assert.rejects(
    refreshSkillInventory(root, policyWithFailingScan(policy, "ENOTDIR: not a directory"), index),
    /ENOTDIR: not a directory/,
  );

  assert.equal(closeCalls, 0, "a failed refresh must not close the fallback index either");
  assert.ok(
    index.skills.some((skill) => skill.name === "keep-open"),
    "the kept index still carries its skills",
  );
});

test("refreshed inventory keeps policy-aware description-first retrieval", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-retrieval-");
  const skillDir = join(root, ".pi", "skills", "vault-search");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    '---\nname: vault-search\ndescription: Search notes with qmd. Triggers: "vault search"\n---\n# Vault\n',
    "utf8",
  );
  await writeFile(
    join(root, ".pi", "skill-shiori.yml"),
    [
      "defaults:",
      "  activation: explicit",
      "candidateInjection:",
      "  maxCandidates: 15",
      "  minScore: 0.5",
      "skills:",
      "  vault-search:",
      "    activation: triggerable",
      "    triggers:",
      "      include:",
      "        - vault search",
      "",
    ].join("\n"),
    "utf8",
  );

  const policy = await loadPolicy(root);
  const { index } = await refreshSkillInventory(root, policy);
  const hits = retrieveCandidatesExpanded("vault search markdown", index.skills, policy, index);

  const vaultHit = hits.find((candidate) => candidate.skill.name === "vault-search");
  assert.ok(vaultHit, "vault-search should be in the hits");
  assert.match(vaultHit.why, /trigger|description/i);

  index.close?.();
});

test("computeInventoryFingerprint changes when skill files change", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-fingerprint-");
  const roots = resolveVaultSkillRoots(root);
  const skillDir = join(root, ".pi", "skills", "demo");
  await mkdir(skillDir, { recursive: true });

  const before = await computeInventoryFingerprint(roots);
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, "---\nname: demo\ndescription: demo\n---\n", "utf8");
  const after = await computeInventoryFingerprint(roots);

  assert.notEqual(before, after);

  await rm(skillFile);
  const removed = await computeInventoryFingerprint(roots);

  assert.notEqual(after, removed, "a removed skill file changes the fingerprint too");
  assert.equal(removed, before, "the emptied tree fingerprints as it did before the file existed");
});

test("computeInventoryFingerprint stays stable while the tree is unchanged", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-fingerprint-stable-");
  const roots = resolveVaultSkillRoots(root);
  const skillDir = join(root, ".pi", "skills", "demo");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n", "utf8");

  const first = await computeInventoryFingerprint(roots);
  const second = await computeInventoryFingerprint(roots);

  assert.equal(first, second, "an unchanged tree must not refresh the index on every turn");
  assert.match(first, /SKILL\.md:[\d.]+:\d+/, "each entry carries path, mtimeMs and size");
});

test("computeInventoryFingerprint changes when a SKILL.md body is rewritten in place", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-body-edit-");
  const roots = resolveVaultSkillRoots(root);
  const skillDir = join(root, ".pi", "skills", "demo");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, "---\nname: demo\ndescription: Initial wording\n---\n# Demo\n", "utf8");

  const policy = await loadPolicy(root);
  const initial = await refreshSkillInventory(root, policy);
  const before = initial.fingerprint;
  assert.equal(
    initial.index.skills.find((skill) => skill.name === "demo")?.description,
    "Initial wording",
  );

  // Same path, different description and different length, so `size` moves even
  // on a filesystem whose mtime resolution is coarser than the rewrite.
  await writeFile(
    skillFile,
    "---\nname: demo\ndescription: Rewritten wording that is longer than the initial one\n---\n# Demo\n",
    "utf8",
  );

  assert.notEqual(
    await computeInventoryFingerprint(roots),
    before,
    "an in-place body edit leaves the path list identical, so mtime and size have to move the fingerprint",
  );
  assert.equal(await isInventoryStale(root, policy, before), true);

  const refreshed = await refreshSkillInventory(root, policy, initial.index);
  assert.equal(
    refreshed.index.skills.find((skill) => skill.name === "demo")?.description,
    "Rewritten wording that is longer than the initial one",
    "the rebuilt index serves the edited description",
  );

  refreshed.index.close?.();
});

test("discoverSkillsFromRoots deduplicates by discovery order", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-dedupe-");
  const piDir = join(root, ".pi", "skills", "shared-name");
  const agentsDir = join(root, ".agents", "skills", "shared-name");
  for (const dir of [piDir, agentsDir]) {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: shared-name\ndescription: duplicate\n---\n",
      "utf8",
    );
  }

  const skills = await discoverSkillsFromRoots(resolveVaultSkillRoots(root));
  const deduped = skills.filter((s) => s.name === "shared-name");
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]?.source, join(root, ".pi", "skills"));
});

/** Inventory record shape the per-root counters read: only `source` matters. */
function skillRecord(name, source) {
  return {
    name,
    description: `${name} description`,
    path: join(source, name, "SKILL.md"),
    source,
  };
}

test("countSkillsByRoot counts indexed skills per configured root", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-counts-");
  const piRoot = join(root, ".pi", "skills");
  const agentsRoot = join(root, ".agents", "skills");
  const emptyRoot = join(root, "custom-skills");
  const unlistedRoot = join(root, "unlisted-skills");
  const skills = [
    skillRecord("first", piRoot),
    skillRecord("second", piRoot),
    skillRecord("third", agentsRoot),
    skillRecord("orphan", unlistedRoot),
  ];

  const counts = countSkillsByRoot(skills, [piRoot, agentsRoot, emptyRoot]);

  assert.equal(counts.get(piRoot), 2);
  assert.equal(counts.get(agentsRoot), 1);
  assert.equal(counts.get(emptyRoot), 0, "a configured root with no skills counts zero");
  assert.deepEqual(
    [...counts.keys()].slice(0, 3),
    [piRoot, agentsRoot, emptyRoot],
    "configured roots keep their order",
  );
  // A skill whose `source` is not a configured root never inflates a configured
  // count; it only adds an entry the formatters do not read.
  assert.equal(counts.get(unlistedRoot), 1);
});

test("formatInventoryRoots keeps one `root (N skills)` line per configured root", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-format-");
  const piRoot = join(root, ".pi", "skills");
  const emptyRoot = join(root, "custom-skills");
  const skills = [skillRecord("first", piRoot), skillRecord("second", piRoot)];

  assert.deepEqual(formatInventoryRoots([piRoot, emptyRoot], skills), [
    `${piRoot} (2 skills)`,
    `${emptyRoot} (0 skills)`,
  ]);
});

test("formatEmptyInventoryRoots names only the roots that contributed nothing", async (t) => {
  const root = await vaultFixture(t, "shiori-vault-empty-roots-");
  const piRoot = join(root, ".pi", "skills");
  const agentsRoot = join(root, ".agents", "skills");
  const customRoot = join(root, "custom-skills");
  const skills = [skillRecord("first", piRoot)];

  assert.deepEqual(formatEmptyInventoryRoots([piRoot, agentsRoot, customRoot], skills), [
    `empty roots: ${agentsRoot} (0 skills), ${customRoot} (0 skills)`,
  ]);
  assert.deepEqual(
    formatEmptyInventoryRoots([piRoot], skills),
    [],
    "no extra line when every configured root contributes at least one skill",
  );
  assert.deepEqual(
    formatEmptyInventoryRoots([], []),
    [],
    "no roots means nothing to call out",
  );
});
