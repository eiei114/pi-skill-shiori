import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildFtsQuery, buildSkillIndex } from "../src/indexer.js";
import { loadPolicy } from "../src/policy.js";

test("buildFtsQuery keeps unicode terms", () => {
  const query = buildFtsQuery("認証まわりのスキルを探して");
  assert.match(query, /認証"\*/);
  assert.match(query, /スキル"\*/);
});

test("buildFtsQuery keeps ascii terms", () => {
  const query = buildFtsQuery("browser scraping screenshot");
  assert.match(query, /browser"\*/);
  assert.match(query, /scraping"\*/);
  assert.match(query, /screenshot"\*/);
});

test("buildFtsQuery quotes hyphenated terms so no bare hyphen survives", () => {
  assert.equal(buildFtsQuery("git-delegate"), '"git-delegate"*');
  assert.equal(buildFtsQuery("skill-shiori"), '"skill-shiori"*');
  // Every emitted term is quoted; a hyphen only ever appears inside quotes.
  const query = buildFtsQuery("git delegate-review");
  assert.equal(query, '"git"* OR "delegate-review"*');
  assert.doesNotMatch(query.replace(/"[^"]*"/g, ""), /-/);
});

test("buildFtsQuery quotes terms split from dot, plus and hash punctuation", () => {
  // The splitter breaks on `.`, `+` and `#`; the surviving terms stay quoted
  // and none of the punctuation reaches the MATCH string.
  const query = buildFtsQuery("node.js c++ f#");
  assert.equal(query, '"node"* OR "js"*');
  assert.doesNotMatch(query, /[.+#]/);
});

test("buildFtsQuery quotes a leading-hyphen term", () => {
  assert.equal(buildFtsQuery("-review"), '"-review"*');
});

/**
 * Temp vault fixture removed when the test finishes. Steps passed to `onTeardown` run before the
 * directory is removed, so an open index is closed first: Windows will not delete a SQLite file
 * that a live handle still owns, and a bare `rm` after-hook then waits instead of failing.
 */
async function vaultFixture(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const teardown = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root: dir, onTeardown: (step) => teardown.push(step) };
}

async function writeSkill(root, name, description) {
  const dir = join(root, ".pi", "skills", name);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  await writeFile(path, `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`, "utf8");
  return { name, description, path, source: join(root, ".pi", "skills") };
}

test("index.search finds a hyphenated skill name instead of returning []", async (t) => {
  const { root, onTeardown } = await vaultFixture(t, "shiori-index-hyphen-");
  const skill = await writeSkill(root, "git-delegate-review", "Delegate code review to a subagent");
  const policy = await loadPolicy(root);
  const index = await buildSkillIndex(root, [skill], policy);
  onTeardown(() => index.close());
  assert.equal(index.retrievalBackend, "sqlite-fts", "fixture expects the SQLite backend");

  const hits = index.search("git-delegate", 5).map((hit) => hit.name);
  assert.ok(hits.includes("git-delegate-review"), "hyphenated query must match the skill");
  assert.ok(
    index.search("review the git-delegate output", 5).some((hit) => hit.name === "git-delegate-review"),
    "a hyphenated term inside a sentence must still match",
  );
});

test("index.search keeps clean-term hits when one query term is hyphenated", async (t) => {
  const { root, onTeardown } = await vaultFixture(t, "shiori-index-mixed-");
  const skills = [
    await writeSkill(root, "git-delegate-review", "Delegate code review to a subagent"),
    await writeSkill(root, "screenshot", "Capture browser screenshots"),
  ];
  const policy = await loadPolicy(root);
  const index = await buildSkillIndex(root, skills, policy);
  onTeardown(() => index.close());
  assert.equal(index.retrievalBackend, "sqlite-fts", "fixture expects the SQLite backend");

  const hits = index.search("screenshot delegate-review", 5).map((hit) => hit.name);
  assert.ok(hits.includes("screenshot"), "the clean term must keep its hits");
  assert.ok(hits.includes("git-delegate-review"), "the hyphenated term must match too");
});
