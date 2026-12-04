import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRecommendedSkills, loadSkillContent } from "../src/load-skills.ts";
import { formatLoadedSkillsSummary } from "../src/prompt.ts";

test("loadRecommendedSkills skips unreadable bodies and keeps the readable ones", async () => {
  const root = await mkdtemp(join(tmpdir(), "shiori-load-skills-"));
  try {
    const readable = await writeSkill(root, "alpha-helper", "# Alpha\nUse alpha for readable work.");
    const missing = await writeSkill(root, "beta-helper", "# Beta\nUse beta for missing work.");
    const directory = await writeSkill(root, "gamma-helper", "# Gamma\nUse gamma for directory work.");
    await rm(missing);
    await rm(directory);
    await mkdir(directory);

    const result = await loadRecommendedSkills([
      makeCandidate("alpha-helper", readable),
      makeCandidate("beta-helper", missing),
      makeCandidate("gamma-helper", directory),
    ]);

    assert.deepEqual(
      result.loaded.map(({ candidate }) => candidate.skill.name),
      ["alpha-helper"],
    );
    assert.match(result.loaded[0].content, /Use alpha for readable work\./);
    assert.deepEqual(result.skipped, [
      { name: "beta-helper", path: missing, reason: "ENOENT" },
      { name: "gamma-helper", path: directory, reason: "EISDIR" },
    ]);

    const summary = formatLoadedSkillsSummary(result.loaded, result.skipped);
    assert.match(summary, /Pre-loaded 1 skill\(s\)/);
    assert.match(summary, /Skipped 2 unreadable skill\(s\): beta-helper \(ENOENT\), gamma-helper \(EISDIR\)/);
    assert.doesNotMatch(summary, /Use alpha for readable work\./, "summary must not print file contents");
    assert.doesNotMatch(summary, /\n\s+at /, "summary must not print a stack trace");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRecommendedSkills reports skips even when every body is unreadable", async () => {
  const root = await mkdtemp(join(tmpdir(), "shiori-load-skills-"));
  try {
    const missing = join(root, "ghost-helper", "SKILL.md");
    const result = await loadRecommendedSkills([makeCandidate("ghost-helper", missing)]);

    assert.deepEqual(result.loaded, []);
    assert.deepEqual(result.skipped, [{ name: "ghost-helper", path: missing, reason: "ENOENT" }]);

    const summary = formatLoadedSkillsSummary(result.loaded, result.skipped);
    assert.match(summary, /Skipped 1 unreadable skill\(s\): ghost-helper \(ENOENT\)/);
    assert.doesNotMatch(summary, /Pre-loaded/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRecommendedSkills without failures keeps the previous summary shape", async () => {
  const root = await mkdtemp(join(tmpdir(), "shiori-load-skills-"));
  try {
    const readable = await writeSkill(root, "alpha-helper", "# Alpha\nUse alpha.");
    const result = await loadRecommendedSkills([makeCandidate("alpha-helper", readable)]);

    assert.deepEqual(result.skipped, []);
    const summary = formatLoadedSkillsSummary(result.loaded, result.skipped);
    assert.match(summary, /Pre-loaded 1 skill\(s\)/);
    assert.doesNotMatch(summary, /Skipped/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadSkillContent still rejects for an explicitly requested unreadable skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "shiori-load-skills-"));
  try {
    const missing = join(root, "ghost-helper", "SKILL.md");
    await assert.rejects(loadSkillContent(missing), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function writeSkill(root, name, body) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  await writeFile(
    path,
    `---\nname: ${name}\ndescription: Helps with ${name} work\n---\n${body}\n`,
    "utf8",
  );
  return path;
}

function makeCandidate(name, path) {
  return {
    skill: {
      name,
      description: `Helps with ${name} work`,
      path,
      source: path,
    },
    score: 1,
    why: "matched skill description",
    reason: "description",
  };
}
