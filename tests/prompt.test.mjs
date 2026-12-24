import assert from "node:assert/strict";
import test from "node:test";
import {
  formatLoadedSkillsSummary,
  formatRecommendKickoffMessage,
  appendPromptSection,
  suppressHostSkillCatalog,
  suppressSkillCatalog,
} from "../src/prompt.js";

test("formatRecommendKickoffMessage embeds multiple pre-loaded skills", () => {
  const message = formatRecommendKickoffMessage("browser scraping screenshot", [
    {
      candidate: {
        skill: {
          name: "playwright-cli",
          description: "Browser automation",
          path: "/tmp/playwright-cli/SKILL.md",
          source: "/tmp/.pi/skills",
        },
        score: 1,
        why: "matched skill description",
        reason: "description",
      },
      content: "# Playwright\n\nUse browser automation.",
    },
    {
      candidate: {
        skill: {
          name: "gstack-browse",
          description: "Headless browser QA",
          path: "/tmp/gstack-browse/SKILL.md",
          source: "/tmp/.pi/skills",
        },
        score: 0.8,
        why: "matched skill description",
        reason: "description",
      },
      content: "# GStack\n\nBrowse the web.",
    },
  ]);

  assert.match(message, /browser scraping screenshot/);
  assert.match(message, /pre-loaded 2 skill\(s\)/);
  assert.match(message, /playwright-cli \[description\]/);
  assert.match(message, /gstack-browse \[description\]/);
  assert.match(message, /# Playwright/);
  assert.match(message, /# GStack/);
});

test("formatRecommendKickoffMessage reports a mixed skip without dropping the loaded skills", () => {
  const message = formatRecommendKickoffMessage(
    "auth login",
    [
      {
        candidate: {
          skill: {
            name: "auth-helper",
            description: "Auth login helper",
            path: "/tmp/auth-helper/SKILL.md",
            source: "/tmp/.pi/skills",
          },
          score: 1,
          why: "matched skill description",
          reason: "description",
        },
        content: "# Auth Helper\n\nUse this skill for auth login work.",
      },
    ],
    [{ name: "auth-token-helper", reason: "ENOENT" }],
  );

  assert.match(message, /pre-loaded 1 skill\(s\): auth-helper/);
  assert.match(message, /Use this skill for auth login work\./);
  assert.doesNotMatch(message, /no matching skills for this task/);
  assert.doesNotMatch(message, /\n\s+at /, "no stack trace reaches the queued message");
});

test("formatRecommendKickoffMessage names the skip when every match was unreadable", () => {
  const message = formatRecommendKickoffMessage(
    "auth login",
    [],
    [
      { name: "auth-helper", reason: "ENOENT" },
      { name: "auth-token-helper", reason: "EISDIR" },
    ],
  );

  assert.match(message, /2 matched skill\(s\) could not be read for this task/);
  assert.match(message, /\/shiori:reload/);
  assert.doesNotMatch(message, /no matching skills for this task/);
  assert.doesNotMatch(message, /ENOENT/);
  assert.doesNotMatch(message, /\n\s+at /, "no stack trace reaches the queued message");
});

test("formatLoadedSkillsSummary lists all matches compactly", () => {
  const summary = formatLoadedSkillsSummary([
    {
      candidate: {
        skill: {
          name: "playwright-cli",
          description: "Browser automation, web scraping, screenshots",
          path: "/tmp/playwright-cli/SKILL.md",
          source: "/tmp/.pi/skills",
        },
        score: 1,
        why: "matched skill description",
        reason: "description",
      },
      content: "",
    },
  ]);

  assert.match(summary, /Pre-loaded 1 skill\(s\)/);
  assert.match(summary, /playwright-cli \[description\] \(1\.00\)/);
});

function sampleXmlCatalog() {
  return [
    "",
    "",
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "",
    "<available_skills>",
    "  <skill>",
    "    <name>pi-skill-shiori</name>",
    "    <description>Skill selection layer</description>",
    "    <location>/tmp/pi-skill-shiori/SKILL.md</location>",
    "  </skill>",
    "  <skill>",
    "    <name>reddit-research</name>",
    "    <description>Research Reddit threads</description>",
    "    <location>/tmp/reddit-research/SKILL.md</location>",
    "  </skill>",
    "  <skill>",
    "    <name>safety-helper</name>",
    "    <description>Safety-critical helper</description>",
    "    <location>/tmp/safety-helper/SKILL.md</location>",
    "  </skill>",
    "</available_skills>",
  ].join("\n");
}

const inventory = [
  {
    name: "pi-skill-shiori",
    description: "Skill selection layer",
    path: "/tmp/pi-skill-shiori/SKILL.md",
    source: "/tmp/.pi/skills",
  },
  {
    name: "safety-helper",
    description: "Safety-critical helper",
    path: "/tmp/safety-helper/SKILL.md",
    source: "/tmp/.pi/skills",
  },
];

test("suppressSkillCatalog keeps only always-visible skills in the XML catalog", () => {
  const result = suppressSkillCatalog(`System prompt prefix${sampleXmlCatalog()}`, {
    alwaysVisible: ["pi-skill-shiori", "safety-helper"],
    skills: inventory,
  });

  assert.equal(result.status, "suppressed");
  assert.match(result.systemPrompt, /<name>pi-skill-shiori<\/name>/);
  assert.match(result.systemPrompt, /<name>safety-helper<\/name>/);
  assert.doesNotMatch(result.systemPrompt, /<name>reddit-research<\/name>/);
});

test("suppressSkillCatalog hides the catalog when no always-visible skills resolve", () => {
  const result = suppressSkillCatalog(`System prompt prefix${sampleXmlCatalog()}`, {
    alwaysVisible: ["ghost-skill"],
    skills: inventory,
  });

  assert.equal(result.status, "suppressed");
  assert.match(result.systemPrompt, /Normal Skill Catalog hidden by Pi Skill Shiori/);
  assert.doesNotMatch(result.systemPrompt, /<available_skills>/);
});

test("suppressSkillCatalog filters markdown catalogs without widening hidden skills", () => {
  const catalog = [
    "",
    "### Available skills",
    "- **pi-skill-shiori**: Skill selection layer",
    "- **reddit-research**: Research Reddit threads",
    "",
    "### How to use skills",
    "Use /skill:name when needed.",
  ].join("\n");

  const result = suppressSkillCatalog(`Prefix${catalog}`, {
    alwaysVisible: ["pi-skill-shiori"],
    skills: inventory,
  });

  assert.equal(result.status, "suppressed");
  assert.match(result.systemPrompt, /\*\*pi-skill-shiori\*\*/);
  assert.doesNotMatch(result.systemPrompt, /reddit-research/);
});

const ompListCatalog = [
  "⁂ Runtime",
  "# Skills & Rules",
  "Matching skill → MUST read skill://<name> first.",
  "<skills>",
  "- auth-helper: Helps with auth login flows",
  "- deploy-kit: Prepares deployments",
  "</skills>",
  "",
  "# Internal URLs",
].join("\n");

const suppressOptions = (alwaysVisible = [], skills = []) => ({ alwaysVisible, skills });

test("suppressHostSkillCatalog hides OMP's skill listing and keeps the block list", () => {
  const result = suppressHostSkillCatalog(["first block", ompListCatalog], suppressOptions());
  assert.equal(result.status, "suppressed");
  assert.equal(result.systemPrompt.length, 2);
  assert.equal(result.systemPrompt[0], "first block");
  assert.doesNotMatch(result.systemPrompt[1], /auth-helper|deploy-kit|<skills>/);
  assert.match(result.systemPrompt[1], /# Skills & Rules\n### Available skills\nNormal Skill Catalog hidden/);
  assert.match(result.systemPrompt[1], /MUST load it with shiori_load_skill first\./);
  assert.match(result.systemPrompt[1], /# Internal URLs$/);
});

test("suppressHostSkillCatalog keeps always-visible skills in both OMP listing formats", () => {
  const xml = [
    "If a skill applies, you MUST read `skill://<name>` before proceeding.",
    "<skills>",
    '<skill name="auth-helper">',
    "Helps with auth login flows",
    "</skill>",
    '<skill name="deploy-kit">',
    "Prepares deployments",
    "</skill>",
    "</skills>",
  ].join("\n");
  for (const catalog of [ompListCatalog, xml]) {
    const result = suppressHostSkillCatalog(
      [catalog],
      suppressOptions(["deploy-kit", "local-only"], [
        { name: "local-only", description: "Known to Shiori only", path: "/x/SKILL.md" },
      ]),
    );
    assert.equal(result.status, "suppressed");
    assert.match(result.systemPrompt[0], /skill:\/\/<name>/);
    assert.match(result.systemPrompt[0], /Prepares deployments/);
    const [native, shiori] = result.systemPrompt[0].split("</skills>");
    assert.doesNotMatch(native, /local-only/, "OMP cannot resolve skill://local-only");
    assert.match(shiori, /MUST load it with shiori_load_skill first\.\n- local-only: .*shiori_load_skill\(\{ skill: "local-only" \}\)/);
    assert.doesNotMatch(result.systemPrompt[0], /auth-helper/);
  }
});

test("suppressHostSkillCatalog leaves unrelated or unclosed <skills> text alone", () => {
  const unrelated = ["# Team notes\n<skills>\n- cooking: pasta\n</skills>"];
  assert.deepEqual(suppressHostSkillCatalog(unrelated, suppressOptions()), {
    systemPrompt: unrelated,
    status: "not-needed",
  });
  const unclosed = ["Read skill://<name> first.\n<skills>\n- a: b"];
  assert.deepEqual(suppressHostSkillCatalog(unclosed, suppressOptions()), {
    systemPrompt: unclosed,
    status: "failed-pattern-not-found",
  });
});

test("suppressHostSkillCatalog changes no block when one boundary is unclear", () => {
  const blocks = [ompListCatalog, "Read skill://<name> first.\n<skills>\n- a: b"];
  assert.deepEqual(suppressHostSkillCatalog(blocks, suppressOptions()), {
    systemPrompt: blocks,
    status: "failed-pattern-not-found",
  });
});

test("suppressHostSkillCatalog keeps Pi's string prompt behaviour", () => {
  const prompt = `Prefix${sampleXmlCatalog()}`;
  assert.deepEqual(
    suppressHostSkillCatalog(prompt, suppressOptions()),
    suppressSkillCatalog(prompt, suppressOptions()),
  );
  assert.equal(suppressHostSkillCatalog(ompListCatalog, suppressOptions()).status, "not-needed");
});

test("appendPromptSection keeps the prompt shape", () => {
  assert.equal(appendPromptSection("a", "\n\nb\n"), "a\n\nb\n");
  assert.deepEqual(appendPromptSection(["a"], "\n\nb\n"), ["a", "b"]);
  assert.deepEqual(appendPromptSection(["a"], ""), ["a"]);
});
