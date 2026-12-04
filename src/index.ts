import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { evaluateAlwaysVisible, formatAlwaysVisibleDiagnostics } from "./always-visible.js";
import { findDuplicates, formatEmptyInventoryRoots, formatInventoryRoots, isAutoRefreshEnabled, isInventoryStale, refreshSkillInventory } from "./inventory.js";
import type { SkillInventory } from "./inventory.js";
import type { SkillIndex } from "./indexer.js";
import { loadRecommendedSkills, loadSkillContent } from "./load-skills.js";
import { formatPlanningKickoffMessage, isPlanningIntent } from "./planning-kickoff.js";
import { createStats, formatTimingSummary, measureTiming } from "./metrics.js";
import { captureLoadedExtensionSource, inspectLoadedExtensionSource } from "./extension-source.js";
import type { LoadedExtensionSource } from "./extension-source.js";
import { createRecommendationFeedback } from "./recommendation-feedback.js";
import { getPolicyPath, loadPolicyWithSource, loadedPolicySignature, type LoadedPolicy } from "./policy.js";
import {
  formatCandidateDetail,
  formatCandidateInjection,
  formatLoadedSkillsSummary,
  formatSkippedSkillsNotice,
  formatRecommendKickoffMessage,
  suppressSkillCatalog,
} from "./prompt.js";
import { formatReasonBadgeSuffix } from "./recommendation-reason.js";
import { retrieveCandidatesExpanded } from "./retrieval-expanded.js";
import type { SkillRecord } from "./types.js";

interface ShioriLoadDetails {
  skill: string;
  path: string;
  bytes: number;
  loadedAt: string;
}

/** Narrow slice of the Pi UI context used to report a failed inventory refresh. */
type InventoryNotifier = Pick<ExtensionUIContext, "notify">;

const SHIORI_CODE_MARKER = "prompt-boundary-v3";
const LOADED_EXTENSION_SOURCE = captureLoadedExtensionSource(import.meta.url);
const RECOMMEND_MAX_CANDIDATES = 5;
const RELOAD_INVENTORY_ONLY = "Shiori inventory only";
const RELOAD_WITH_RUNTIME = "Shiori inventory + Pi runtime resources";
const RECOMMEND_QUEUE_TASK = "Pre-load matches and queue task for agent";
const RECOMMEND_REVIEW_ONLY = "Review recommendations only";
const CANCEL_CHOICE = "Cancel";

export default function piSkillShiori(
  pi: ExtensionAPI,
  loadedExtensionSource: LoadedExtensionSource = LOADED_EXTENSION_SOURCE,
) {
  let index: SkillIndex | undefined;
  let inventoryFingerprint: string | undefined;
  let inventoryRoots: string[] = [];
  let loadedPolicy: LoadedPolicy | undefined;
  let policyWarnings: string[] = [];
  let warnedAlwaysVisibleMissing = new Set<string>();
  let warnedInventoryRefreshFailed = false;
  const stats = createStats();
  const recommendationFeedback = createRecommendationFeedback();

  async function reload(cwd: string, currentPolicy?: LoadedPolicy, ui?: InventoryNotifier): Promise<SkillIndex> {
    currentPolicy ??= await loadPolicyWithSource(cwd);
    const policy = currentPolicy.policy;
    let inventory: SkillInventory;
    try {
      inventory = await measureTiming(
        stats.timing.inventoryRefresh,
        () => refreshSkillInventory(cwd, policy, index),
      );
    } catch (error) {
      // A failed scan must not cost the index that is already open: keep it and
      // its fingerprint so the next search still works, and report it once.
      if (!index || !inventoryFingerprint) throw error;
      warnInventoryRefreshFailed(ui, error);
      return index;
    }
    warnedInventoryRefreshFailed = false;
    index = inventory.index;
    inventoryFingerprint = inventory.fingerprint;
    inventoryRoots = inventory.roots;
    loadedPolicy = currentPolicy;
    policyWarnings = currentPolicy.warnings ?? [];
    stats.inventoryCount = index.skills.length;
    stats.duplicateCount = findDuplicates(index.skills).size;
    stats.lastReloadAt = index.builtAt;
    stats.retrievalBackend = index.retrievalBackend;
    stats.suppressionStatus = policy.zeroCatalog.enabled ? "not-needed" : "disabled";
    stats.inventoryRefreshCount += 1;
    return index;
  }

  async function ensureIndex(cwd: string, ui?: InventoryNotifier): Promise<SkillIndex> {
    if (!index || !inventoryFingerprint) {
      return reload(cwd, undefined, ui);
    }

    const currentPolicy = await loadPolicyWithSource(cwd);
    if (!loadedPolicy || loadedPolicySignature(currentPolicy) !== loadedPolicySignature(loadedPolicy)) {
      stats.inventoryAutoRefreshCount += 1;
      return reload(cwd, currentPolicy, ui);
    }

    const policy = currentPolicy.policy;
    loadedPolicy = currentPolicy;
    policyWarnings = currentPolicy.warnings ?? [];
    if (!isAutoRefreshEnabled(policy)) {
      return index;
    }

    let stale: boolean;
    try {
      stale = await isInventoryStale(cwd, policy, inventoryFingerprint);
    } catch (error) {
      warnInventoryRefreshFailed(ui, error);
      return index;
    }

    if (stale) {
      stats.inventoryAutoRefreshCount += 1;
      return reload(cwd, currentPolicy, ui);
    }

    return index;
  }

  /** Report a failed refresh once per session; a successful refresh re-arms it. */
  function warnInventoryRefreshFailed(ui: InventoryNotifier | undefined, error: unknown): void {
    if (warnedInventoryRefreshFailed) return;
    warnedInventoryRefreshFailed = true;
    const message = error instanceof Error ? error.message : String(error);
    ui?.notify(
      `Pi Skill Shiori: inventory refresh failed; keeping the previous index — ${message}`,
      "warning",
    );
  }

  function withRecommendLimits(current: SkillIndex) {
    return {
      ...current.policy,
      candidateInjection: {
        ...current.policy.candidateInjection,
        maxCandidates: Math.max(current.policy.candidateInjection.maxCandidates, RECOMMEND_MAX_CANDIDATES),
      },
    };
  }

  pi.on("session_start", async (_event, ctx) => {
    await reload(ctx.cwd, undefined, ctx.ui);
  });

  pi.on("session_shutdown", () => {
    index?.close?.();
    index = undefined;
    inventoryFingerprint = undefined;
    inventoryRoots = [];
    loadedPolicy = undefined;
    policyWarnings = [];
  });

  pi.on("input", async (event) => {
    if (/^\/(skill:|shiori:)/.test(event.text.trim())) {
      stats.explicitInvocationCount += 1;
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const current = await ensureIndex(ctx.cwd, ctx.ui);
    if (!current.policy.zeroCatalog.enabled) return;

    const alwaysVisible = evaluateAlwaysVisible(current.policy.alwaysVisible, current.skills);
    for (const name of alwaysVisible.missing) {
      if (warnedAlwaysVisibleMissing.has(name)) continue;
      warnedAlwaysVisibleMissing.add(name);
      ctx.ui.notify(
        `Pi Skill Shiori: always-visible skill not found in inventory: ${name}`,
        "warning",
      );
    }

    const suppression = suppressSkillCatalog(event.systemPrompt, {
      alwaysVisible: current.policy.alwaysVisible,
      skills: current.skills,
    });
    stats.suppressionStatus = suppression.status;
    if (suppression.status === "failed-pattern-not-found") {
      ctx.ui.notify("Pi Skill Shiori: Skill Catalog suppression pattern not found; leaving system prompt unchanged.", "warning");
    }

    if (event.messageType === "custom") {
      return { systemPrompt: suppression.systemPrompt };
    }

    const candidates = await measureTiming(
      stats.timing.retrieval,
      () => retrieveCandidatesExpanded(event.prompt, current.skills, current.policy, current),
    );
    if (candidates.length === 0) {
      stats.zeroCandidateCount += 1;
      recommendationFeedback.recordZeroCandidates("auto-inject");
    } else {
      stats.candidateHitCount += 1;
      recommendationFeedback.recordRecommendation(
        "auto-inject",
        candidates.map((candidate) => candidate.skill.name),
      );
    }

    const injection = formatCandidateInjection(candidates);
    const candidateSection = injection ? `\n\n## Pi Skill Shiori Candidates\n\n${injection}\n` : "";

    return {
      systemPrompt: `${suppression.systemPrompt}${candidateSection}`,
    };
  });

  pi.registerTool({
    name: "shiori_recommend",
    label: "Shiori Recommend",
    description: "Find Agent Skills that match a natural-language task description.",
    promptSnippet: "Search the skill inventory for skills matching a task description",
    promptGuidelines: [
      "Use shiori_recommend when you need to discover which Agent Skills fit a task before loading them.",
      "shiori_recommend may return multiple pre-loaded skills; follow all relevant ones.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Natural-language description of what you want to do" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const current = await ensureIndex(ctx.cwd, ctx.ui);
      const policy = withRecommendLimits(current);
      const candidates = await measureTiming(
        stats.timing.retrieval,
        () => retrieveCandidatesExpanded(params.task, current.skills, policy, current),
      );
      const candidateNames = candidates.map((candidate) => candidate.skill.name);
      const { loaded, skipped } = await loadRecommendedSkills(candidates);
      recommendationFeedback.recordRecommendation(
        "tool",
        candidateNames,
        loaded.map((entry) => entry.candidate.skill.name),
      );
      const summary = formatLoadedSkillsSummary(loaded, skipped);
      const blocks = loaded.map(({ candidate, content }) => ({
        type: "text" as const,
        text: `## ${candidate.skill.name}\n\n${content}`,
      }));
      return {
        content: summary
          ? [{ type: "text", text: summary }, ...blocks]
          : [{ type: "text", text: "No matching skills for that task." }],
        details: {
          query: params.task,
          matches: candidates.map((c) => `${c.skill.name}${formatReasonBadgeSuffix(c.reason)}`),
          ...(skipped.length > 0 ? { skipped } : {}),
        },
      };
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as
        | { query?: string; matches?: string[]; skipped?: Array<{ name: string; reason: string }> }
        | undefined;
      const names = details?.matches?.join(", ") ?? "none";
      const skippedCount = details?.skipped?.length ?? 0;
      const collapsed = skippedCount > 0
        ? `${theme.fg("success", "✓ Shiori")} ${theme.bold(names)} ${theme.fg("warning", `(${skippedCount} unreadable skipped)`)}`
        : `${theme.fg("success", "✓ Shiori")} ${theme.bold(names)}`;
      if (!expanded) return new Text(collapsed, 0, 0);
      const query = details?.query ? `\n${theme.fg("dim", details.query)}` : "";
      const skipped = skippedCount > 0
        ? `\n${theme.fg("warning", formatSkippedSkillsNotice(details!.skipped!))}`
        : "";
      return new Text(`${collapsed}${query}${skipped}`, 0, 0);
    },
  });

  pi.registerTool({
    name: "shiori_load_skill",
    label: "Shiori Load Skill",
    description: "Load one Agent Skill by name from the Pi Skill Shiori inventory.",
    promptSnippet: "Load an Agent Skill by name after Pi Skill Shiori recommends it.",
    promptGuidelines: [
      "Use shiori_load_skill only when a Pi Skill Shiori candidate is relevant to the user's current request.",
    ],
    parameters: Type.Object({
      skill: Type.String({ description: "Agent Skill name to load" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const current = await ensureIndex(ctx.cwd, ctx.ui);
      const record = findSkill(params.skill, current.skills);
      if (!record) throw new Error(`Skill not found: ${params.skill}`);
      const content = await loadSkillContent(record.path);
      stats.loadedSkillCount += 1;
      recommendationFeedback.recordSkillLoaded(record.name);
      const details: ShioriLoadDetails = {
        skill: record.name,
        path: record.path,
        bytes: Buffer.byteLength(content, "utf8"),
        loadedAt: new Date().toISOString(),
      };
      return {
        content: [{ type: "text", text: `Loaded ${record.name} from ${record.path}\n\n${content}` }],
        details,
      };
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as Partial<ShioriLoadDetails> | undefined;
      if (!details?.skill) {
        return new Text(theme.fg("success", "Loaded skill"), 0, 0);
      }
      const size = typeof details.bytes === "number" ? formatBytes(details.bytes) : "unknown size";
      const collapsed = `${theme.fg("success", "✓ Loaded")} ${theme.bold(details.skill)} ${theme.fg("muted", `(${size})`)}`;
      if (!expanded) return new Text(collapsed, 0, 0);
      const path = details.path ? `\n${theme.fg("dim", details.path)}` : "";
      return new Text(`${collapsed}${path}`, 0, 0);
    },
  });

  pi.registerCommand("shiori:doctor", {
    description: "Show Pi Skill Shiori configuration and inventory status",
    handler: async (_args, ctx) => {
      const current = await ensureIndex(ctx.cwd, ctx.ui);
      const duplicates = findDuplicates(current.skills);
      const alwaysVisible = evaluateAlwaysVisible(current.policy.alwaysVisible, current.skills);
      const extensionSource = inspectLoadedExtensionSource(loadedExtensionSource);
      const doctorLines = [
        "Pi Skill Shiori doctor",
        `policy: ${loadedPolicy?.path ?? "default"}`,
        `policySource: ${loadedPolicy?.source ?? "default"}`,
        `projectPolicy: ${getPolicyPath(ctx.cwd)}`,
        ...formatPolicyWarnings(policyWarnings),
        `zeroCatalog: ${current.policy.zeroCatalog.enabled ? "enabled" : "disabled"}`,
        `skills: ${current.skills.length}`,
        `duplicates: ${duplicates.size}`,
        `alwaysVisible: ${current.policy.alwaysVisible.join(", ") || "none"}`,
        ...formatAlwaysVisibleDiagnostics(alwaysVisible),
        "inventoryRoots:",
        ...formatInventoryRoots(inventoryRoots, current.skills).map((line) => `  - ${line}`),
        ...formatEmptyInventoryRoots(inventoryRoots, current.skills).map((line) => `  ${line}`),
        `autoRefreshOnChange: ${isAutoRefreshEnabled(current.policy) ? "enabled" : "disabled"}`,
        `retrievalBackend: ${current.retrievalBackend}`,
        `suppression: ${stats.suppressionStatus}`,
        `code: ${SHIORI_CODE_MARKER}`,
        `builtAt: ${current.builtAt}`,
        `extensionSource: ${formatExtensionSource(extensionSource)}`,
      ];
      const hasWarning =
        duplicates.size > 0 ||
        stats.suppressionStatus === "failed-pattern-not-found" ||
        alwaysVisible.missing.length > 0 ||
        alwaysVisible.duplicates.length > 0 ||
        policyWarnings.length > 0 ||
        extensionSource.status === "changed";
      ctx.ui.notify(doctorLines.join("\n"), hasWarning ? "warning" : "info");
    },
  });

  pi.registerCommand("shiori:reload", {
    description: "Rebuild Pi Skill Shiori inventory and optional Pi runtime resources",
    handler: async (_args, ctx) => {
      let target = RELOAD_INVENTORY_ONLY;
      if (ctx.hasUI) {
        const choice = await ctx.ui.select("Reload what?", [
          RELOAD_INVENTORY_ONLY,
          RELOAD_WITH_RUNTIME,
          CANCEL_CHOICE,
        ]);
        if (!choice || choice === CANCEL_CHOICE) {
          ctx.ui.notify("Reload cancelled.", "info");
          return;
        }
        target = choice;
      }

      await reload(ctx.cwd, undefined, ctx.ui);
      if (target === RELOAD_WITH_RUNTIME) {
        await ctx.reload();
        return;
      }
      ctx.ui.notify(`Pi Skill Shiori reloaded: ${stats.inventoryCount} skills (${stats.retrievalBackend})`, "info");
    },
  });

  pi.registerCommand("shiori:recommend", {
    description: "Recommend Agent Skills for a natural-language task and queue it for the agent",
    handler: async (_args, ctx) => {
      const current = await ensureIndex(ctx.cwd, ctx.ui);
      if (!ctx.hasUI) {
        ctx.ui.notify("Run /shiori:recommend in the Pi UI to enter a task description.", "warning");
        return;
      }

      const input = await ctx.ui.input(
        "What do you want help with?",
        "Describe your task in natural language…",
      );
      const query = input?.trim();
      if (!query) {
        ctx.ui.notify("Recommendation cancelled.", "info");
        return;
      }

      const action = await ctx.ui.select("How should Shiori use these recommendations?", [
        RECOMMEND_QUEUE_TASK,
        RECOMMEND_REVIEW_ONLY,
        CANCEL_CHOICE,
      ]);
      if (!action || action === CANCEL_CHOICE) {
        ctx.ui.notify("Recommendation cancelled.", "info");
        return;
      }

      const policy = withRecommendLimits(current);
      const candidates = await measureTiming(
        stats.timing.retrieval,
        () => retrieveCandidatesExpanded(query, current.skills, policy, current),
      );
      const candidateNames = candidates.map((candidate) => candidate.skill.name);
      const planning = isPlanningIntent(query);
      const reviewOnly = action === RECOMMEND_REVIEW_ONLY;
      const { loaded, skipped } = planning || reviewOnly
        ? { loaded: [], skipped: [] }
        : await loadRecommendedSkills(candidates);
      recommendationFeedback.recordRecommendation(
        "command",
        candidateNames,
        loaded.map((entry) => entry.candidate.skill.name),
      );
      const summary = planning || reviewOnly
        ? candidates.length > 0
          ? `Matched ${candidates.length} skill(s): ${candidates.map((c) => `${c.skill.name}${formatReasonBadgeSuffix(c.reason)}`).join(", ")}`
          : ""
        : formatLoadedSkillsSummary(loaded, skipped);

      if (summary) {
        ctx.ui.notify(summary, "info");
      } else {
        ctx.ui.notify("No matching skills for that request.", "warning");
      }

      if (!reviewOnly) {
        const kickoff = isPlanningIntent(query)
          ? formatPlanningKickoffMessage(query, candidates)
          : formatRecommendKickoffMessage(query, loaded, skipped);
        pi.sendUserMessage(kickoff);
        ctx.ui.notify(
          isPlanningIntent(query)
            ? "Queued dev-plan intake for the agent."
            : loaded.length > 0
              ? `Pre-loaded ${loaded.length} skill(s) and queued task for the agent.`
              : "Queued task for the agent.",
          "info",
        );
        return;
      }

      if (candidates.length === 0) {
        return;
      }

      const choice = await ctx.ui.select("Follow up on a recommendation:", [
        ...candidates.map((candidate) => `${candidate.skill.name}${formatReasonBadgeSuffix(candidate.reason)}`),
        "Done",
      ]);
      if (!choice || choice === "Done") {
        return;
      }

      const selected = candidates.find(
        (candidate) => choice === `${candidate.skill.name}${formatReasonBadgeSuffix(candidate.reason)}`,
      );
      if (!selected) {
        return;
      }

      ctx.ui.notify(formatCandidateDetail(selected), "info");

      const shouldLoad = await ctx.ui.confirm(
        "Load this skill?",
        `The agent can call shiori_load_skill({ skill: "${selected.skill.name}" }) to read the full SKILL.md.`,
      );
      if (shouldLoad) {
        ctx.ui.notify(
          `Ask the agent to run: shiori_load_skill({ skill: "${selected.skill.name}" })`,
          "info",
        );
      }
    },
  });

  pi.registerCommand("shiori:stats", {
    description: "Show Pi Skill Shiori operational counters and recommendation feedback",
    handler: async (_args, ctx) => {
      const payload = {
        ...stats,
        timing: {
          inventoryRefresh: { ...stats.timing.inventoryRefresh },
          retrieval: { ...stats.timing.retrieval },
        },
        recommendationFeedback: recommendationFeedback.summarize(),
        ...(policyWarnings.length > 0 ? { policyWarnings } : {}),
        extensionSource: inspectLoadedExtensionSource(loadedExtensionSource),
      };
      ctx.ui.notify(
        [
          ...formatPolicyWarnings(policyWarnings),
          recommendationFeedback.formatSummary(),
          formatTimingSummary(stats.timing),
          "",
          JSON.stringify(payload, null, 2),
        ].join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("shiori:bootstrap", {
    description: "Generate a review policy draft from discovered skill descriptions",
    handler: async (_args, ctx) => {
      const outputPath = getPolicyPath(ctx.cwd).replace(/\.yml$/, ".generated.yml");
      try {
        const current = await ensureIndex(ctx.cwd, ctx.ui);
        const draft = renderGeneratedPolicy(current.skills);
        // A project without a policy has no `.pi/` either, and `writeFile` does
        // not create parent directories: build the draft parent first.
        await mkdir(dirname(outputPath), { recursive: true });
        await writeFile(outputPath, draft, "utf8");
        ctx.ui.notify(`Generated ${outputPath}`, "info");
      } catch (error) {
        // Degrade like the other handlers: report it and keep the session alive.
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Pi Skill Shiori: bootstrap failed; no draft written — ${message}`, "warning");
      }
    },
  });
}

function formatExtensionSource(
  extensionSource: ReturnType<typeof inspectLoadedExtensionSource>,
): string {
  if (extensionSource.status === "current") return "current";
  if (extensionSource.status === "changed") {
    return "changed on disk — restart Pi to load the new extension code; /shiori:reload cannot replace cached modules";
  }
  return `unavailable (${extensionSource.reason ?? "read-failed"})`;
}

function findSkill(name: string, skills: SkillRecord[]): SkillRecord | undefined {
  return skills.find((skill) => skill.name === name);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return `${(bytes / 1024).toFixed(1)}KB`;
}

function formatPolicyWarnings(warnings: string[]): string[] {
  if (warnings.length === 0) return [];
  return [
    `policyWarnings: ${warnings.length}`,
    ...warnings.map((warning) => `  - ${warning}`),
  ];
}


function renderGeneratedPolicy(skills: SkillRecord[]): string {
  const lines = [
    "zeroCatalog:",
    "  enabled: false",
    "defaults:",
    "  activation: explicit",
    "candidateInjection:",
    "  maxCandidates: 5",
    "  minScore: 0.62",
    "alwaysVisible:",
    "  - pi-skill-shiori",
    "skills:",
  ];

  for (const skill of skills) {
    const triggerable = /proactively activate|triggers?:|use when/i.test(skill.description);
    lines.push(`  ${skill.name}:`);
    lines.push(`    activation: ${triggerable ? "triggerable" : "explicit"}`);
    if (triggerable) {
      lines.push("    triggers:");
      lines.push("      include:");
      lines.push(`        - ${JSON.stringify(skill.name)}`);
      lines.push("      exclude: []");
    }
    lines.push(`    path: ${JSON.stringify(relativeForYaml(skill.path))}`);
  }

  return `${lines.join("\n")}\n`;
}

function relativeForYaml(path: string): string {
  return path.replace(/\\/g, "/");
}
