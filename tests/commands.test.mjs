import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piSkillShiori from "../src/index.ts";

const RELOAD_INVENTORY_ONLY = "Shiori inventory only";
const RELOAD_WITH_RUNTIME = "Shiori inventory + Pi runtime resources";
const RECOMMEND_QUEUE_TASK = "Pre-load matches and queue task for agent";
const RECOMMEND_REVIEW_ONLY = "Review recommendations only";
// Simulating an unreadable skill root needs a user the kernel actually denies:
// root bypasses directory permissions and Windows ignores the mode bits.
const UNREADABLE_SKILL_ROOT_SKIP =
  process.getuid?.() === 0 || process.platform === "win32"
    ? "requires a non-root POSIX user to simulate an unreadable skill root"
    : false;

test("shiori:reload uses UI selection instead of --runtime args", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd, { selects: [RELOAD_INVENTORY_ONLY] });

    await commands.get("shiori:reload").handler("--runtime", ctx);

    assert.equal(ctx.reloadCount, 0);
    assert.match(ctx.notifications.at(-1).message, /Pi Skill Shiori reloaded:/);

    await commands.get("shiori:stats").handler("", ctx);
    const payload = readStatsPayload(ctx.notifications.at(-1).message);
    assert.equal(payload.timing.inventoryRefresh.count, 1);
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:reload can reload runtime from UI selection", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd, { selects: [RELOAD_WITH_RUNTIME] });

    await commands.get("shiori:reload").handler("", ctx);

    assert.equal(ctx.reloadCount, 1);
    assert.equal(ctx.notifications.length, 0);
  } finally {
    await cleanup(cwd, events);
  }
});

test("inventory auto-refresh opt-out keeps new skills hidden until shiori:reload", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  const { HOME, USERPROFILE } = process.env;
  try {
    // Keep discovery out of the user's global skill root on Unix and Windows.
    const home = join(cwd, "home");
    await mkdir(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    await writeFile(join(cwd, ".pi", "skill-shiori.yml"), "inventory:\n  autoRefreshOnChange: false\n", "utf8");

    const ctx = makeCommandContext(cwd, { selects: [RELOAD_INVENTORY_ONLY] });
    const doctor = commands.get("shiori:doctor").handler;
    await events.get("session_start")({}, ctx);

    await doctor("", ctx);
    assert.match(ctx.notifications.at(-1).message, /^autoRefreshOnChange: disabled$/m);
    assert.match(ctx.notifications.at(-1).message, /^skills: 1$/m);

    const addedSkill = join(cwd, ".pi", "skills", "release-helper");
    await mkdir(addedSkill);
    await writeFile(
      join(addedSkill, "SKILL.md"),
      "---\nname: release-helper\ndescription: Helps prepare release notes\n---\n# Release Helper\n",
      "utf8",
    );

    await doctor("", ctx);
    assert.match(ctx.notifications.at(-1).message, /^skills: 1$/m, "inventory stays unchanged before reload");

    await commands.get("shiori:reload").handler("", ctx);
    assert.match(ctx.notifications.at(-1).message, /^Pi Skill Shiori reloaded: 2 skills \([^)]+\)$/);
    assert.equal(ctx.reloadCount, 0, "inventory-only reload must not reload the Pi runtime");

    await doctor("", ctx);
    assert.match(ctx.notifications.at(-1).message, /^autoRefreshOnChange: disabled$/m);
    assert.match(ctx.notifications.at(-1).message, /^skills: 2$/m, "reload makes the new skill visible in this session");
  } finally {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(cwd, events);
  }
});

test("a failing inventory refresh keeps the previous index and warns once", { skip: UNREADABLE_SKILL_ROOT_SKIP }, async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  const ctx = makeCommandContext(cwd, {
    inputs: ["auth login", "auth login"],
    selects: [RECOMMEND_REVIEW_ONLY, "Done", RECOMMEND_REVIEW_ONLY, "Done"],
  });
  const skillsRoot = join(cwd, ".pi", "skills");
  const policyPath = join(cwd, ".pi", "skill-shiori.yml");
  const refreshWarnings = () =>
    ctx.notifications.filter(({ message }) => /inventory refresh failed; keeping the previous index/.test(message));
  const recommendations = () =>
    ctx.notifications.filter(({ message }) => /^Matched \d+ skill\(s\):/.test(message)).map(({ message }) => message);
  const recommend = commands.get("shiori:recommend").handler;
  const doctor = commands.get("shiori:doctor").handler;

  try {
    await events.get("session_start")({}, ctx);
    await recommend("", ctx);
    const matchesBeforeFailure = recommendations();
    assert.equal(matchesBeforeFailure.length, 1);

    // A policy edit plus an unreadable skill root makes the next refresh reject
    // inside discovery, the way a root that loses its permissions mid-session does.
    await writeFile(
      policyPath,
      [
        "defaults:",
        "  activation: explicit",
        "candidateInjection:",
        "  maxCandidates: 3",
        "  minScore: 0.4",
        "skills:",
        "  auth-helper:",
        "    activation: triggerable",
        "    triggers:",
        "      include:",
        "        - auth",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(skillsRoot, 0o000);
    try {
      await doctor("", ctx);
      assert.equal(refreshWarnings().length, 1, "the first failed refresh warns once");
      assert.equal(refreshWarnings()[0].level, "warning");
      assert.match(refreshWarnings()[0].message, /EACCES: permission denied/);
      assert.match(ctx.notifications.at(-1).message, /^skills: 1$/m, "doctor reports the kept index");

      await doctor("", ctx);
      assert.equal(refreshWarnings().length, 1, "an identical failure does not repeat the warning");
      assert.match(ctx.notifications.at(-1).message, /^skills: 1$/m);

      await recommend("", ctx);
      assert.deepEqual(
        recommendations(),
        [...matchesBeforeFailure, ...matchesBeforeFailure],
        "the kept index still recommends the same skills",
      );
    } finally {
      await chmod(skillsRoot, 0o755);
    }

    // The next successful refresh re-arms the warning for a later failure.
    await doctor("", ctx);
    assert.equal(refreshWarnings().length, 1, "a successful refresh does not warn");
    assert.match(ctx.notifications.at(-1).message, /^skills: 1$/m);

    await chmod(skillsRoot, 0o000);
    try {
      await doctor("", ctx);
      assert.equal(refreshWarnings().length, 2, "a later failure warns again after a successful refresh");
    } finally {
      await chmod(skillsRoot, 0o755);
    }
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor reports the effective policy source", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd);

    await commands.get("shiori:doctor").handler("", ctx);

    const message = ctx.notifications.at(-1).message;
    assert.match(message, new RegExp(`policy: ${escapeRegExp(join(cwd, ".pi", "skill-shiori.yml"))}`));
    assert.match(message, /policySource: project/);
    assert.match(message, new RegExp(`projectPolicy: ${escapeRegExp(join(cwd, ".pi", "skill-shiori.yml"))}`));
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor and shiori:stats report clamped policy values", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "defaults:",
        "  activation: trigerable",
        "candidateInjection:",
        "  maxCandidates: -1",
        "  minScore: \"high\"",
        "skills:",
        "  auth-helper:",
        "    activation: triggerable",
        "    triggers:",
        "      include:",
        "        - auth",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:doctor").handler("", ctx);

    const doctor = ctx.notifications.at(-1);
    assert.equal(doctor.level, "warning");
    assert.match(doctor.message, /^policyWarnings: 3$/m);
    assert.match(doctor.message, /- defaults\.activation: expected "explicit" or "triggerable"/);
    assert.match(doctor.message, /- candidateInjection\.maxCandidates: expected an integer between 0 and 10/);
    assert.match(doctor.message, /- candidateInjection\.minScore: expected a finite number between 0 and 1/);
    // The existing doctor lines stay in place.
    assert.match(doctor.message, /policySource: project/);
    assert.match(doctor.message, /zeroCatalog: disabled/);

    await commands.get("shiori:stats").handler("", ctx);

    const stats = ctx.notifications.at(-1);
    assert.match(stats.message, /^policyWarnings: 3$/m);
    const payload = readStatsPayload(stats.message);
    assert.equal(payload.policyWarnings.length, 3);
    // Existing /shiori:stats payload keys keep their shape.
    assert.equal(typeof payload.inventoryCount, "number");
    assert.equal(typeof payload.timing.retrieval.count, "number");
    assert.ok(payload.recommendationFeedback);
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor and shiori:stats report a malformed auto-refresh opt-out", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    await writeFile(join(cwd, ".pi", "skill-shiori.yml"), 'inventory:\n  autoRefreshOnChange: "false"\n', "utf8");
    const ctx = makeCommandContext(cwd);
    const warning = 'inventory.autoRefreshOnChange: expected a YAML boolean, got "false"; auto-refresh remains enabled by default';

    await commands.get("shiori:doctor").handler("", ctx);
    const doctor = ctx.notifications.at(-1);
    assert.equal(doctor.level, "warning");
    assert.match(doctor.message, /^autoRefreshOnChange: enabled$/m);
    assert.match(doctor.message, /^policyWarnings: 1$/m);
    assert.ok(doctor.message.includes(`  - ${warning}`));

    await commands.get("shiori:stats").handler("", ctx);
    const stats = ctx.notifications.at(-1);
    assert.deepEqual(readStatsPayload(stats.message).policyWarnings, [warning]);
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor reloads when policy source changes mid-session", async () => {
  const cwd = await makeSkillProject({ withPolicy: false });
  const home = await mkdtemp(join(tmpdir(), "shiori-home-test-"));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const { commands, events } = registerExtension();
  try {
    await events.get("session_start")({}, { cwd });
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(join(home, ".pi", "agent", "skill-shiori.yml"), "zeroCatalog:\n  enabled: true\n", "utf8");

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:doctor").handler("", ctx);

    const message = ctx.notifications.at(-1).message;
    assert.match(message, /policySource: global/);
    assert.match(message, /zeroCatalog: enabled/);
  } finally {
    process.env.HOME = previousHome;
    process.env.USERPROFILE = previousUserProfile;
    await cleanup(cwd, events);
    await rm(home, { recursive: true, force: true });
  }
});

test("before_agent_start reads the correct message field from the Pi 1.2.0 event union", async () => {
  const cwd = await makeSkillProject({ zeroCatalog: true });
  const { events } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd);
    await events.get("session_start")({}, ctx);

    const beforeAgentStart = events.get("before_agent_start");
    const customResult = await beforeAgentStart({
      messageType: "custom",
      message: {
        role: "custom",
        customType: "test",
        content: [{ type: "text", text: "auth login" }],
        display: false,
        timestamp: Date.now(),
      },
      systemPrompt: "<available_skills><skill><name>auth-helper</name><description>Helps with auth login flows</description></skill></available_skills>",
    }, ctx);
    assert.doesNotMatch(customResult.systemPrompt, /<available_skills>/);
    assert.doesNotMatch(customResult.systemPrompt, /Pi Skill Shiori Candidates/);

    const userResult = await beforeAgentStart({
      messageType: "user",
      prompt: "auth login",
      images: [],
      systemPrompt: "system instructions",
    }, ctx);
    assert.match(userResult.systemPrompt, /auth-helper/);
  } finally {
    await cleanup(cwd, events);
  }
});

test("dual hook activation keeps /skill: pass-through while injecting triggerable candidates", async () => {
  const cwd = await makeSkillProject({ withPolicy: false });
  const home = await mkdtemp(join(tmpdir(), "shiori-home-test-"));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  // Keep discovery out of the user's global skill root so the inventory is
  // exactly the two fixtures below on Unix and Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const { commands, events, tools } = registerExtension();
  try {
    const releaseSkillDir = join(cwd, ".pi", "skills", "release-helper");
    await mkdir(releaseSkillDir, { recursive: true });
    await writeFile(
      join(releaseSkillDir, "SKILL.md"),
      [
        "---",
        "name: release-helper",
        "description: Prepares release notes for a new version",
        "---",
        "# Release Helper",
        "Use this skill for release notes work.",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "zeroCatalog:",
        "  enabled: true",
        "alwaysVisible: []",
        "defaults:",
        "  activation: explicit",
        "candidateInjection:",
        "  maxCandidates: 3",
        "  minScore: 0.5",
        "skills:",
        "  auth-helper:",
        "    activation: explicit",
        "  release-helper:",
        "    activation: triggerable",
        "    triggers:",
        "      include:",
        "        - release notes",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await events.get("session_start")({}, ctx);

    // Input hook: an explicit /skill: request passes through untouched and is
    // counted, while an ordinary prompt is not.
    const input = events.get("input");
    assert.deepEqual(await input({ text: "/skill:auth-helper" }), { action: "continue" });
    assert.deepEqual(await input({ text: "auth login" }), { action: "continue" });

    await commands.get("shiori:stats").handler("", ctx);
    const afterInput = readStatsPayload(ctx.notifications.at(-1).message);
    assert.equal(afterInput.explicitInvocationCount, 1, "only the /skill: input increments the explicit counter");

    // before_agent_start hook: same session, candidate injection for a prompt
    // that only matches the triggerable skill.
    const catalog = [
      "<available_skills>",
      "  <skill>",
      "    <name>auth-helper</name>",
      "    <description>Helps with auth login flows</description>",
      "  </skill>",
      "  <skill>",
      "    <name>release-helper</name>",
      "    <description>Prepares release notes for a new version</description>",
      "  </skill>",
      "</available_skills>",
    ].join("\n");
    const result = await events.get("before_agent_start")({
      messageType: "user",
      prompt: "release notes for the next version",
      images: [],
      systemPrompt: catalog,
    }, ctx);

    assert.doesNotMatch(result.systemPrompt, /<available_skills>/);
    assert.match(result.systemPrompt, /Normal Skill Catalog hidden by Pi Skill Shiori\./);

    const candidateSection = result.systemPrompt.slice(
      result.systemPrompt.indexOf("## Pi Skill Shiori Candidates"),
    );
    assert.match(candidateSection, /- release-helper \[trigger\]: Prepares release notes/);
    assert.doesNotMatch(candidateSection, /auth-helper/, "explicit skills stay out of candidate injection");

    // The explicitly requested skill is loadable even though it was never
    // offered as a candidate: explicit pass-through never depends on the
    // triggerable candidate filter.
    const loaded = await tools.get("shiori_load_skill").execute(
      "call-1",
      { skill: "auth-helper" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(loaded.details.skill, "auth-helper");
    assert.match(loaded.content[0].text, /Use this skill for auth login work\./);

    await commands.get("shiori:stats").handler("", ctx);
    const afterAgentStart = readStatsPayload(ctx.notifications.at(-1).message);
    assert.equal(afterAgentStart.explicitInvocationCount, 1, "candidate injection must not change the explicit counter");
    assert.equal(afterAgentStart.candidateHitCount, 1);
    assert.equal(afterAgentStart.zeroCandidateCount, 0);
    assert.equal(afterAgentStart.suppressionStatus, "suppressed");
    assert.equal(afterAgentStart.loadedSkillCount, 1);
    assert.deepEqual(afterAgentStart.policyWarnings, undefined);
  } finally {
    process.env.HOME = previousHome;
    process.env.USERPROFILE = previousUserProfile;
    await cleanup(cwd, events);
    await rm(home, { recursive: true, force: true });
  }
});

test("shiori:recommend reads query from UI input and queues the recommendation flow", async () => {
  const cwd = await makeSkillProject();
  const { commands, events, sentUserMessages } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd, {
      inputs: ["auth login"],
      selects: [RECOMMEND_QUEUE_TASK],
    });

    await commands.get("shiori:recommend").handler("ignored positional text", ctx);

    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /^auth login\n/);
    assert.match(sentUserMessages[0], /auth-helper/);
    assert.match(sentUserMessages[0], /Use this skill for auth login work\./);
    assert.doesNotMatch(sentUserMessages[0], /ignored positional text/);

    await commands.get("shiori:stats").handler("", ctx);
    const payload = readStatsPayload(ctx.notifications.at(-1).message);
    assert.equal(payload.timing.retrieval.count, 1);
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:recommend review mode is selected through UI instead of --pick args", async () => {
  const cwd = await makeSkillProject();
  const { commands, events, sentUserMessages } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd, {
      inputs: ["auth login"],
      selects: [RECOMMEND_REVIEW_ONLY, "auth-helper [trigger]"],
      confirms: [false],
    });

    await commands.get("shiori:recommend").handler("--pick ignored", ctx);

    assert.equal(sentUserMessages.length, 0);
    assert.ok(
      ctx.notifications.some(({ message }) => /Matched \d+ skill\(s\): .*auth-helper/.test(message)),
      JSON.stringify(ctx.notifications),
    );
    assert.ok(ctx.notifications.some(({ message }) => /Description: Helps with auth login flows/.test(message)));
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori_load_skill returns the skill body and records the load", async () => {
  const cwd = await makeSkillProject();
  const { commands, events, tools } = registerExtension();
  try {
    const ctx = makeCommandContext(cwd);
    const result = await tools.get("shiori_load_skill").execute("call-1", { skill: "auth-helper" }, undefined, undefined, ctx);
    const skillPath = join(cwd, ".pi", "skills", "auth-helper", "SKILL.md");
    const skillBody = [
      "---",
      "name: auth-helper",
      "description: Helps with auth login flows",
      "---",
      "# Auth Helper",
      "Use this skill for auth login work.",
      "",
    ].join("\n");

    assert.deepEqual(result.content, [{
      type: "text",
      text: `Loaded auth-helper from ${skillPath}\n\n${skillBody}`,
    }]);
    assert.equal(result.details.skill, "auth-helper");
    assert.equal(result.details.path, skillPath);
    assert.equal(result.details.bytes, Buffer.byteLength(skillBody, "utf8"));
    assert.ok(Number.isFinite(Date.parse(result.details.loadedAt)));

    await commands.get("shiori:stats").handler("", ctx);
    assert.equal(readStatsPayload(ctx.notifications.at(-1).message).loadedSkillCount, 1);
  } finally {
    await cleanup(cwd, events);
  }
});

test("before_agent_start survives wrongly shaped skill triggers", async () => {
  const cwd = await makeSkillProject({ withPolicy: false });
  const { commands, events } = registerExtension();
  try {
    // A single string where the documented shape is a list: before this guard the
    // registered hook threw TypeError (includes.find is not a function).
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "zeroCatalog:",
        "  enabled: true",
        "defaults:",
        "  activation: triggerable",
        "skills:",
        "  auth-helper:",
        "    triggers:",
        "      include: auth",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await events.get("session_start")({}, ctx);

    const beforeAgentStart = events.get("before_agent_start");
    const result = await beforeAgentStart({
      messageType: "user",
      prompt: "auth login",
      images: [],
      systemPrompt: "system instructions",
    }, ctx);

    // The skill is still recommended through the description fallback, and the
    // hook returns instead of throwing.
    assert.match(result.systemPrompt, /auth-helper/);

    await commands.get("shiori:doctor").handler("", ctx);
    const doctor = ctx.notifications.filter((entry) => /Pi Skill Shiori doctor/.test(entry.message)).at(-1);
    assert.equal(doctor.level, "warning");
    assert.match(
      doctor.message,
      /- skills\.auth-helper\.triggers\.include: expected a list of strings, got a string; dropped/,
    );
  } finally {
    await cleanup(cwd, events);
  }
});

test("before_agent_start ignores non-string trigger entries", async () => {
  const cwd = await makeSkillProject({ withPolicy: false });
  const { events } = registerExtension();
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "zeroCatalog:",
        "  enabled: true",
        "defaults:",
        "  activation: triggerable",
        "skills:",
        "  auth-helper:",
        "    triggers:",
        "      include:",
        "        - 42",
        "",
      ].join("\n"),
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await events.get("session_start")({}, ctx);

    const beforeAgentStart = events.get("before_agent_start");
    const result = await beforeAgentStart({
      messageType: "user",
      prompt: "auth login",
      images: [],
      systemPrompt: "system instructions",
    }, ctx);

    // Previously TypeError: input.toLowerCase is not a function.
    assert.match(result.systemPrompt, /auth-helper/);
  } finally {
    await cleanup(cwd, events);
  }
});

// Minimal theme stub: the renderer only needs fg/bold for these views.
const plainTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function registerExtension() {
  const commands = new Map();
  const events = new Map();
  const tools = new Map();
  const sentUserMessages = [];
  piSkillShiori({
    on(name, handler) {
      events.set(name, handler);
    },
    registerTool(options) {
      tools.set(options.name, options);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    sendUserMessage(message) {
      sentUserMessages.push(message);
    },
  });
  return { commands, events, tools, sentUserMessages };
}

async function cleanup(cwd, events) {
  await events.get("session_shutdown")?.();
  await rm(cwd, { recursive: true, force: true });
}

function makeCommandContext(cwd, { inputs = [], selects = [], confirms = [] } = {}) {
  const notifications = [];
  return {
    cwd,
    hasUI: true,
    reloadCount: 0,
    notifications,
    async reload() {
      this.reloadCount += 1;
    },
    ui: {
      notify(message, level = "info") {
        notifications.push({ message, level });
      },
      async input() {
        return inputs.shift();
      },
      async select() {
        return selects.shift();
      },
      async confirm() {
        return confirms.shift() ?? false;
      },
    },
  };
}

function readStatsPayload(message) {
  return JSON.parse(message.slice(message.indexOf("{")));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function makeSkillProject({ withPolicy = true, zeroCatalog = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "shiori-command-test-"));
  const skillDir = join(cwd, ".pi", "skills", "auth-helper");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    [
      "---",
      "name: auth-helper",
      "description: Helps with auth login flows",
      "---",
      "# Auth Helper",
      "Use this skill for auth login work.",
      "",
    ].join("\n"),
    "utf8",
  );
  if (withPolicy) {
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        ...(zeroCatalog ? ["zeroCatalog:", "  enabled: true"] : []),
        "defaults:",
        "  activation: explicit",
        "candidateInjection:",
        "  maxCandidates: 3",
        "  minScore: 0.5",
        "skills:",
        "  auth-helper:",
        "    activation: triggerable",
        "    triggers:",
        "      include:",
        "        - auth",
        "",
      ].join("\n"),
      "utf8",
    );
  }
  return cwd;
}

test("a skill deleted after indexing is skipped while the readable matches still load", async () => {
  const cwd = await makeSkillProject();
  const { commands, events, tools, sentUserMessages } = registerExtension();
  try {
    // Keep the indexed candidate list frozen so the deletion happens between
    // indexing and body load, the same race a mid-session delete produces.
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "inventory:",
        "  autoRefreshOnChange: false",
        "defaults:",
        "  activation: explicit",
        "candidateInjection:",
        "  maxCandidates: 3",
        "  minScore: 0.5",
        "",
      ].join("\n"),
      "utf8",
    );
    const vanishedDir = join(cwd, ".pi", "skills", "auth-token-helper");
    await mkdir(vanishedDir, { recursive: true });
    const vanishedPath = join(vanishedDir, "SKILL.md");
    await writeFile(
      vanishedPath,
      "---\nname: auth-token-helper\ndescription: Helps with auth login token flows\n---\n# Auth Token Helper\n",
      "utf8",
    );

    const ctx = makeCommandContext(cwd, {
      inputs: ["auth login"],
      selects: [RECOMMEND_QUEUE_TASK],
    });
    await events.get("session_start")({}, ctx);
    await rm(vanishedPath);

    const result = await tools.get("shiori_recommend").execute("call-1", { task: "auth login" }, undefined, undefined, ctx);
    const allText = result.content.map((block) => block.text).join("\n");
    assert.match(allText, /Pre-loaded 1 skill\(s\)/);
    assert.match(allText, /Skipped 1 unreadable skill\(s\): auth-token-helper \(ENOENT\)/);
    assert.match(allText, /Use this skill for auth login work\./);
    assert.doesNotMatch(allText, /\n\s+at /, "no stack trace reaches the tool text");
    assert.deepEqual(result.details.skipped, [
      { name: "auth-token-helper", path: vanishedPath, reason: "ENOENT" },
    ]);

    // The tool's own view must not hide the skip behind a successful match.
    const collapsedView = tools
      .get("shiori_recommend")
      .renderResult(result, { expanded: false }, plainTheme)
      .render(120)
      .join("\n");
    assert.match(collapsedView, /1 unreadable skipped/);
    const expandedView = tools
      .get("shiori_recommend")
      .renderResult(result, { expanded: true }, plainTheme)
      .render(120)
      .join("\n");
    assert.match(expandedView, /Skipped 1 unreadable skill\(s\): auth-token-helper \(ENOENT\)/);

    await commands.get("shiori:recommend").handler("", ctx);
    assert.ok(
      ctx.notifications.some(({ message }) => /Skipped 1 unreadable skill\(s\): auth-token-helper \(ENOENT\)/.test(message)),
      JSON.stringify(ctx.notifications),
    );
    assert.equal(sentUserMessages.length, 1);
    assert.match(sentUserMessages[0], /pre-loaded 1 skill\(s\): auth-helper/);
    assert.doesNotMatch(sentUserMessages[0], /auth-token-helper/);

    // The explicit single-skill path still fails loudly for the unreadable skill.
    await assert.rejects(
      tools.get("shiori_load_skill").execute("call-2", { skill: "auth-token-helper" }, undefined, undefined, ctx),
      { code: "ENOENT" },
    );
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor names configured inventory roots that contributed no skills", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  const { HOME, USERPROFILE } = process.env;
  try {
    // Keep discovery out of the user's global skill root on Unix and Windows.
    const home = join(cwd, "home");
    await mkdir(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // The common misconfiguration: a root that exists but holds no SKILL.md,
    // plus one that does not exist at all.
    await mkdir(join(cwd, "custom-skills"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      "inventory:\n  roots:\n    - custom-skills\n    - typo-skills\n",
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:doctor").handler("", ctx);
    const message = ctx.notifications.at(-1).message;

    const piRoot = join(cwd, ".pi", "skills");
    const customRoot = join(cwd, "custom-skills");
    const typoRoot = join(cwd, "typo-skills");
    // The existing per-root list keeps its `root (N skills)` shape.
    assert.ok(message.includes(`  - ${piRoot} (1 skills)`), message);
    assert.ok(message.includes(`  - ${customRoot} (0 skills)`), message);

    const emptyLine = message.split("\n").find((line) => line.includes("empty roots:"));
    assert.ok(emptyLine, message);
    assert.ok(emptyLine.includes(`${customRoot} (0 skills)`), emptyLine);
    assert.ok(emptyLine.includes(`${typoRoot} (0 skills)`), emptyLine);
    assert.ok(!emptyLine.includes(piRoot), "a root that contributed skills is not called empty");
  } finally {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(cwd, events);
  }
});

test("shiori:doctor prints no empty-root line when every root contributes a skill", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  const { HOME, USERPROFILE } = process.env;
  try {
    const home = join(cwd, "home");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // Cover all three default roots so none of them is empty.
    for (const [dir, name, description] of [
      [join(home, ".pi", "agent", "skills", "global-helper"), "global-helper", "Global helper for auth work"],
      [join(cwd, ".agents", "skills", "agents-helper"), "agents-helper", "Project helper for auth work"],
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
        "utf8",
      );
    }

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:doctor").handler("", ctx);
    const message = ctx.notifications.at(-1).message;

    assert.match(message, /^skills: 3$/m, "the fixture fills every default root");
    assert.ok(!message.includes("empty roots:"), message);
  } finally {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(cwd, events);
  }
});

test("shiori:bootstrap creates a missing .pi directory instead of failing with ENOENT", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "shiori-bootstrap-test-"));
  const home = join(cwd, "home");
  const { commands, events } = registerExtension();
  const { HOME, USERPROFILE } = process.env;
  try {
    // Keep discovery out of the user's global skill root on Unix and Windows.
    await mkdir(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const skillDir = join(cwd, ".agents", "skills", "auth-helper");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: auth-helper\ndescription: Helps with auth login flows\n---\n# Auth Helper\n",
      "utf8",
    );
    // A frozen inventory keeps ensureIndex off the filesystem, so dropping `.pi`
    // leaves the project in the state README step 4 can be reached in before
    // step 2: an open index and no `.pi/` for the draft to be written into.
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await writeFile(
      join(home, ".pi", "agent", "skill-shiori.yml"),
      "inventory:\n  autoRefreshOnChange: false\n",
      "utf8",
    );
    // A regular file where the FTS cache directory belongs makes buildSkillIndex
    // fall back to token-match, so the open index holds no handle into `.pi/`
    // and the directory can be removed on every platform (Windows refuses to
    // unlink an open SQLite file, which would hide the case under test).
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi", "cache"), "not a directory\n", "utf8");

    const ctx = makeCommandContext(cwd);
    await events.get("session_start")({}, ctx);
    await rm(join(cwd, ".pi"), { recursive: true, force: true });

    await commands.get("shiori:bootstrap").handler("", ctx);

    const draftPath = join(cwd, ".pi", "skill-shiori.generated.yml");
    const notice = ctx.notifications.at(-1);
    assert.equal(notice.level, "info");
    assert.equal(notice.message, `Generated ${draftPath}`);
    const draft = await readFile(draftPath, "utf8");
    assert.match(draft, /^skills:$/m);
    assert.match(draft, /^  auth-helper:$/m);
    assert.ok(draft.endsWith("\n"), "the draft is complete, not half-written");
    for (const { message } of ctx.notifications) {
      assert.doesNotMatch(message, /ENOENT/, "no raw filesystem error reaches the UI");
      assert.doesNotMatch(message, /\n\s+at /, "no stack trace reaches the UI");
    }
  } finally {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(cwd, events);
  }
});

test("shiori:bootstrap reports an unwritable draft target instead of throwing", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    // The draft target is already a directory, so the write cannot succeed:
    // the handler must report it and leave the session usable.
    await mkdir(join(cwd, ".pi", "skill-shiori.generated.yml"), { recursive: true });

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:bootstrap").handler("", ctx);

    const failure = ctx.notifications.at(-1);
    assert.equal(failure.level, "warning");
    assert.match(failure.message, /^Pi Skill Shiori: bootstrap failed; no draft written \u2014 /);
    assert.doesNotMatch(failure.message, /\n\s+at /, "no stack trace reaches the UI");

    await commands.get("shiori:doctor").handler("", ctx);
    assert.match(ctx.notifications.at(-1).message, /Pi Skill Shiori doctor/);
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:bootstrap draft keeps runtime fields and omits the inert path field", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    // A "use when" description makes the second skill triggerable, so the
    // draft covers both the plain and the triggers-carrying skill shape.
    const triggerableDir = join(cwd, ".pi", "skills", "deploy-kit");
    await mkdir(triggerableDir, { recursive: true });
    await writeFile(
      join(triggerableDir, "SKILL.md"),
      "---\nname: deploy-kit\ndescription: Use when preparing deployments\n---\n# Deploy Kit\n",
      "utf8",
    );

    const ctx = makeCommandContext(cwd);
    await commands.get("shiori:bootstrap").handler("", ctx);

    assert.equal(ctx.notifications.at(-1).level, "info");
    const draft = await readFile(join(cwd, ".pi", "skill-shiori.generated.yml"), "utf8");
    assert.match(draft, /^zeroCatalog:$/m);
    assert.match(draft, /^defaults:$/m);
    assert.match(draft, /^candidateInjection:$/m);
    assert.match(draft, /^alwaysVisible:$/m);
    assert.match(draft, /^skills:$/m);
    assert.match(draft, /^  auth-helper:\n    activation: explicit$/m);
    assert.match(draft, /^  deploy-kit:\n    activation: triggerable\n    triggers:$/m);
    assert.doesNotMatch(draft, /^\s*path:/m, "the draft only carries fields the runtime honours");
  } finally {
    await cleanup(cwd, events);
  }
});

test("shiori:doctor and shiori:stats report an unsupported skills.<name>.path condition", async () => {
  const cwd = await makeSkillProject();
  const { commands, events } = registerExtension();
  try {
    await writeFile(
      join(cwd, ".pi", "skill-shiori.yml"),
      [
        "skills:",
        "  auth-helper:",
        "    activation: triggerable",
        '    path: ".pi/skills/auth-helper/SKILL.md"',
        "",
      ].join("\n"),
      "utf8",
    );
    const ctx = makeCommandContext(cwd);
    const warning = "skills.auth-helper.path: not supported yet; the skill name alone selects the skill";

    await commands.get("shiori:doctor").handler("", ctx);
    const doctor = ctx.notifications.at(-1);
    assert.equal(doctor.level, "warning");
    assert.match(doctor.message, /^policyWarnings: 1$/m);
    assert.ok(doctor.message.includes(`  - ${warning}`));

    await commands.get("shiori:stats").handler("", ctx);
    assert.deepEqual(readStatsPayload(ctx.notifications.at(-1).message).policyWarnings, [warning]);
  } finally {
    await cleanup(cwd, events);
  }
});
