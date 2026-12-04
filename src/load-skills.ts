import { readFile } from "node:fs/promises";
import type { SkillCandidate } from "./types.js";

export interface LoadedSkill {
  candidate: SkillCandidate;
  content: string;
}

export interface SkippedSkill {
  name: string;
  path: string;
  reason: string;
}

export interface RecommendedSkillsLoad {
  loaded: LoadedSkill[];
  skipped: SkippedSkill[];
}

export function loadSkillContent(path: string): Promise<string> {
  return readFile(path, "utf8");
}

export async function loadRecommendedSkills(candidates: SkillCandidate[]): Promise<RecommendedSkillsLoad> {
  const loaded: LoadedSkill[] = [];
  const skipped: SkippedSkill[] = [];
  for (const candidate of candidates) {
    try {
      const content = await loadSkillContent(candidate.skill.path);
      loaded.push({ candidate, content });
    } catch (error) {
      // One unreadable SKILL.md must not sink the whole recommendation: report
      // it briefly (no body, no stack) and keep loading the remaining skills.
      skipped.push({
        name: candidate.skill.name,
        path: candidate.skill.path,
        reason: readFailureReason(error),
      });
    }
  }
  return { loaded, skipped };
}

function readFailureReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code) return code;
  return error instanceof Error ? error.message : String(error);
}
