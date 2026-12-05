import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { normalizeAlwaysVisible } from "./always-visible.js";
import type { ShioriPolicy, SkillActivation, SkillPolicy } from "./types.js";

export type PolicySourceKind = "project" | "global" | "default";

export interface LoadedPolicy {
  policy: ShioriPolicy;
  source: PolicySourceKind;
  path?: string;
  /** Human-readable reports for policy values that were rejected and defaulted. */
  warnings?: string[];
}

export interface PolicyLoadOptions {
  globalPolicyPath?: string;
}

export const DEFAULT_POLICY: ShioriPolicy = {
  zeroCatalog: { enabled: false },
  defaults: { activation: "explicit" },
  candidateInjection: { maxCandidates: 3, minScore: 0.62 },
  alwaysVisible: ["pi-skill-shiori"],
  skills: {},
};

const MAX_CANDIDATES_MIN = 0;
const MAX_CANDIDATES_MAX = 10;
const MIN_SCORE_MIN = 0;
const MIN_SCORE_MAX = 1;

export function getPolicyPath(cwd: string): string {
  return join(cwd, ".pi", "skill-shiori.yml");
}

export function getGlobalPolicyPath(): string {
  return join(homedir(), ".pi", "agent", "skill-shiori.yml");
}

export async function loadPolicy(cwd: string, options: PolicyLoadOptions = {}): Promise<ShioriPolicy> {
  return (await loadPolicyWithSource(cwd, options)).policy;
}

export async function loadPolicyWithSource(cwd: string, options: PolicyLoadOptions = {}): Promise<LoadedPolicy> {
  const projectPath = getPolicyPath(cwd);
  const projectPolicy = await readPolicyIfPresent(projectPath);
  if (projectPolicy) {
    return withWarnings({ policy: projectPolicy.policy, source: "project", path: projectPath }, projectPolicy.warnings);
  }

  const globalPath = options.globalPolicyPath ?? getGlobalPolicyPath();
  const globalPolicy = await readPolicyIfPresent(globalPath);
  if (globalPolicy) {
    return withWarnings({ policy: globalPolicy.policy, source: "global", path: globalPath }, globalPolicy.warnings);
  }

  return { policy: DEFAULT_POLICY, source: "default" };
}

/**
 * Identifies the *effective* policy so a reload only happens when behaviour
 * changes. Rejected raw values collapse into the same defaults, so a file edit
 * that is clamped away keeps the signature stable. Warnings are intentionally
 * excluded: they are diagnostics, not policy state.
 */
export function loadedPolicySignature(loaded: LoadedPolicy): string {
  return JSON.stringify({
    source: loaded.source,
    path: loaded.path ?? null,
    policy: loaded.policy,
  });
}

interface NormalizedPolicy {
  policy: ShioriPolicy;
  warnings: string[];
}

async function readPolicyIfPresent(path: string): Promise<NormalizedPolicy | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  let document: unknown;
  try {
    document = parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse Shiori policy file ${path}: ${message}`, { cause: error });
  }

  return normalizePolicy(document);
}

function withWarnings(loaded: LoadedPolicy, warnings: string[]): LoadedPolicy {
  return warnings.length > 0 ? { ...loaded, warnings } : loaded;
}

function normalizePolicy(document: unknown): NormalizedPolicy {
  const warnings: string[] = [];

  let root: Record<string, unknown> = {};
  if (!isPlainObject(document)) {
    // `parse` returns null for an empty document and a scalar for a wrongly shaped
    // one; both mean the file has no policy mapping at all.
    warnings.push(
      `policy: expected a mapping at the document root, got ${describeKind(document)}; using built-in defaults`,
    );
  } else {
    root = document;
  }

  const zeroCatalogSection = readPolicySection(root, "zeroCatalog", warnings);
  const defaultsSection = readPolicySection(root, "defaults", warnings);
  const candidateInjectionSection = readPolicySection(root, "candidateInjection", warnings);
  const inventorySection = readPolicySection(root, "inventory", warnings);

  const extraRoots = readInventoryRoots(inventorySection, warnings);
  const autoRefreshOnChange = inventorySection.autoRefreshOnChange;
  if (Object.hasOwn(inventorySection, "autoRefreshOnChange") && typeof autoRefreshOnChange !== "boolean") {
    warnings.push(
      `inventory.autoRefreshOnChange: expected a YAML boolean, got ${describeValue(autoRefreshOnChange)}; auto-refresh remains enabled by default`,
    );
  }

  return {
    policy: {
      zeroCatalog: {
        enabled: readZeroCatalogEnabled(zeroCatalogSection, warnings),
      },
      defaults: {
        activation: readDefaultActivation(defaultsSection, warnings),
      },
      candidateInjection: {
        maxCandidates: readMaxCandidates(candidateInjectionSection, warnings),
        minScore: readMinScore(candidateInjectionSection, warnings),
      },
      alwaysVisible: normalizeAlwaysVisible(readAlwaysVisible(root, warnings)).allowlist,
      inventory:
        extraRoots.length > 0 || autoRefreshOnChange === false
          ? {
              roots: extraRoots.length > 0 ? extraRoots : undefined,
              autoRefreshOnChange: typeof autoRefreshOnChange === "boolean" ? autoRefreshOnChange : undefined,
            }
          : undefined,
      skills: readSkills(root, warnings),
    },
    warnings,
  };
}

function readPolicySection(
  root: Record<string, unknown>,
  name: "zeroCatalog" | "defaults" | "candidateInjection" | "inventory",
  warnings: string[],
): Record<string, unknown> {
  const value = root[name];
  if (isPlainObject(value)) return value;
  if (Object.prototype.hasOwnProperty.call(root, name)) {
    warnings.push(`${name}: expected a mapping, got ${describeKind(value)}; using built-in defaults`);
  }
  return {};
}

function readZeroCatalogEnabled(section: Record<string, unknown>, warnings: string[]): boolean {
  const fallback = DEFAULT_POLICY.zeroCatalog.enabled;
  const value = section.enabled;
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  // A truthy non-boolean (e.g. a quoted "false") used to silently enable
  // suppression; reject it so the catalog stays and the typo is reported.
  warnings.push(`zeroCatalog.enabled: expected a YAML boolean, got ${describeValue(value)}; using ${fallback}`);
  return fallback;
}

function readDefaultActivation(section: Record<string, unknown>, warnings: string[]): SkillActivation {
  const fallback = DEFAULT_POLICY.defaults.activation;
  const value = section.activation;
  if (value === undefined || value === null) return fallback;
  if (isActivation(value)) return value;
  warnings.push(
    `defaults.activation: expected "explicit" or "triggerable", got ${describeValue(value)}; using ${JSON.stringify(fallback)}`,
  );
  return fallback;
}

function readMaxCandidates(section: Record<string, unknown>, warnings: string[]): number {
  const fallback = DEFAULT_POLICY.candidateInjection.maxCandidates;
  const value = section.maxCandidates;
  if (value === undefined || value === null) return fallback;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MAX_CANDIDATES_MIN &&
    value <= MAX_CANDIDATES_MAX
  ) {
    return value;
  }
  warnings.push(
    `candidateInjection.maxCandidates: expected an integer between ${MAX_CANDIDATES_MIN} and ${MAX_CANDIDATES_MAX}, got ${describeValue(value)}; using ${fallback}`,
  );
  return fallback;
}

function readMinScore(section: Record<string, unknown>, warnings: string[]): number {
  const fallback = DEFAULT_POLICY.candidateInjection.minScore;
  const value = section.minScore;
  if (value === undefined || value === null) return fallback;
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_SCORE_MIN &&
    value <= MIN_SCORE_MAX
  ) {
    return value;
  }
  warnings.push(
    `candidateInjection.minScore: expected a finite number between ${MIN_SCORE_MIN} and ${MIN_SCORE_MAX}, got ${describeValue(value)}; using ${fallback}`,
  );
  return fallback;
}

function readAlwaysVisible(root: Record<string, unknown>, warnings: string[]): string[] | undefined {
  const value = root.alwaysVisible;
  if (value === undefined || value === null) return DEFAULT_POLICY.alwaysVisible;
  const names = readStringList("alwaysVisible", value, warnings);
  // A wrongly shaped allowlist falls back to the built-in one: silently letting
  // `alwaysVisible: "auth-helper"` through would either split it per character
  // or blank out the allowlist entirely.
  return names ?? DEFAULT_POLICY.alwaysVisible;
}

function readInventoryRoots(section: Record<string, unknown>, warnings: string[]): string[] {
  const value = section.roots;
  if (value === undefined || value === null) return [];
  const roots = readStringList("inventory.roots", value, warnings);
  if (roots === undefined) return [];
  return roots.map((entry) => entry.trim()).filter(Boolean);
}

function readSkills(root: Record<string, unknown>, warnings: string[]): Record<string, SkillPolicy> {
  const value = root.skills;
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    warnings.push(
      `skills: expected a mapping of skill names to skill policies, got ${describeKind(value)}; using no skills`,
    );
    return {};
  }

  const skills: Record<string, SkillPolicy> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) {
      warnings.push(`skills.${name}: expected a mapping, got ${describeKind(entry)}; dropped`);
      continue;
    }
    skills[name] = readSkillPolicy(name, entry, warnings);
  }

  return skills;
}

function readSkillPolicy(
  name: string,
  entry: Record<string, unknown>,
  warnings: string[],
): SkillPolicy {
  const { activation, triggers, ...rest } = entry;
  const skill = { ...rest } as SkillPolicy;

  // Selection is by name only; a `path` condition is kept in the policy but
  // nothing reads it, so report it instead of silently ignoring it.
  if (entry.path !== undefined && entry.path !== null) {
    warnings.push(`skills.${name}.path: not supported yet; the skill name alone selects the skill`);
  }

  if (activation !== undefined && activation !== null) {
    if (isActivation(activation)) {
      skill.activation = activation;
    } else {
      warnings.push(
        `skills.${name}.activation: expected "explicit" or "triggerable", got ${describeValue(activation)}; ignored so defaults.activation applies`,
      );
    }
  }

  if (triggers !== undefined && triggers !== null) {
    const normalizedTriggers = readSkillTriggers(name, triggers, warnings);
    if (normalizedTriggers) skill.triggers = normalizedTriggers;
  }

  return skill;
}

/**
 * Trigger lists feed `includes.find` / `includesNormalized` in retrieval, so a
 * string or a non-string entry crashed the `before_agent_start` hook with a
 * TypeError. Only string lists survive; everything else is dropped with a
 * field-path warning so the session keeps running on the default policy.
 */
function readSkillTriggers(
  name: string,
  value: unknown,
  warnings: string[],
): SkillPolicy["triggers"] | undefined {
  const path = `skills.${name}.triggers`;
  if (!isPlainObject(value)) {
    warnings.push(`${path}: expected a mapping, got ${describeKind(value)}; dropped`);
    return undefined;
  }

  const triggers: NonNullable<SkillPolicy["triggers"]> = {};
  for (const field of ["include", "exclude"] as const) {
    const list = value[field];
    if (list === undefined || list === null) continue;
    const entries = readStringList(`${path}.${field}`, list, warnings);
    if (entries !== undefined) triggers[field] = entries;
  }

  return Object.keys(triggers).length > 0 ? triggers : undefined;
}

/**
 * Reads a policy field that must be a list of strings. Returns `undefined` when
 * the value is not a list at all, and a (possibly shortened) list otherwise.
 */
function readStringList(field: string, value: unknown, warnings: string[]): string[] | undefined {
  if (!Array.isArray(value)) {
    warnings.push(`${field}: expected a list of strings, got ${describeKind(value)}; dropped`);
    return undefined;
  }

  const entries: string[] = [];
  let dropped = 0;
  for (const entry of value) {
    if (typeof entry === "string") {
      entries.push(entry);
    } else {
      dropped += 1;
    }
  }

  if (dropped > 0) {
    const noun = dropped === 1 ? "non-string entry" : "non-string entries";
    warnings.push(`${field}: expected a list of strings, dropped ${dropped} ${noun}`);
  }

  return entries;
}

function isActivation(value: unknown): value is SkillActivation {
  return value === "explicit" || value === "triggerable";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function describeKind(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "a mapping";
  if (typeof value === "string") return "a string";
  if (typeof value === "number") return "a number";
  if (typeof value === "boolean") return "a boolean";
  return typeof value;
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return describeKind(value);
}
