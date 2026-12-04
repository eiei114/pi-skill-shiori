import {
  computeInventoryFingerprint,
  discoverSkillsFromRoots,
  findDuplicates,
  resolveVaultSkillRoots,
} from "./discovery.js";
import { buildSkillIndex, type SkillIndex } from "./indexer.js";
import type { ShioriPolicy } from "./types.js";

export interface SkillInventory {
  index: SkillIndex;
  roots: string[];
  fingerprint: string;
}

export function isAutoRefreshEnabled(policy: ShioriPolicy): boolean {
  return policy.inventory?.autoRefreshOnChange !== false;
}

export async function refreshSkillInventory(
  cwd: string,
  policy: ShioriPolicy,
  previous?: SkillIndex,
): Promise<SkillInventory> {
  const roots = resolveVaultSkillRoots(cwd, policy);
  const [skills, fingerprint] = await Promise.all([
    discoverSkillsFromRoots(roots),
    computeInventoryFingerprint(roots),
  ]);
  const index = await buildSkillIndex(cwd, skills, policy);
  // Close only once the replacement exists: a scan that rejects (a skill root
  // removed or unreadable between refreshes) must leave the caller's live index
  // and its SQLite handle usable.
  previous?.close?.();
  return { index, roots, fingerprint };
}

export async function isInventoryStale(
  cwd: string,
  policy: ShioriPolicy,
  fingerprint: string,
): Promise<boolean> {
  const roots = resolveVaultSkillRoots(cwd, policy);
  const current = await computeInventoryFingerprint(roots);
  return current !== fingerprint;
}

export function countSkillsByRoot(skills: SkillIndex["skills"], roots: string[]): Map<string, number> {
  const counts = new Map(roots.map((root) => [root, 0]));
  for (const skill of skills) {
    counts.set(skill.source, (counts.get(skill.source) ?? 0) + 1);
  }
  return counts;
}

export function formatInventoryRoots(roots: string[], skills: SkillIndex["skills"]): string[] {
  const counts = countSkillsByRoot(skills, roots);
  return roots.map((root) => `${root} (${counts.get(root) ?? 0} skills)`);
}

/**
 * Name the configured roots that contributed no indexed skill as one extra
 * line, so a diagnostic reader does not have to scan the per-root list for a
 * `(0 skills)` entry. Returns [] when every root contributes at least one
 * skill, so callers print nothing extra in the healthy case.
 */
export function formatEmptyInventoryRoots(roots: string[], skills: SkillIndex["skills"]): string[] {
  const counts = countSkillsByRoot(skills, roots);
  const empty = roots.filter((root) => (counts.get(root) ?? 0) === 0);
  if (empty.length === 0) return [];
  return [`empty roots: ${empty.map((root) => `${root} (0 skills)`).join(", ")}`];
}

export { findDuplicates };
