import { parse } from "yaml";
import { readFileSync } from "node:fs";

/** Minimal shape of a scenario file (PRD 14.1); grows as milestones add fields. */
export interface Scenario {
  id: string;
  script: { at: string }[];
  expect?: Record<string, unknown>;
}

export function loadScenario(path: string): Scenario {
  return parse(readFileSync(path, "utf8")) as Scenario;
}

/** "5m" -> 5, "0m" -> 0 (PRD scenario script uses minute offsets). */
export function parseOffsetMinutes(at: string): number {
  const m = /^(\d+)m$/.exec(at.trim());
  if (!m) throw new Error(`unrecognised scenario offset: ${at}`);
  return Number(m[1]);
}
