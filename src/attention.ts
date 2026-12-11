import type { BlockerSignal } from "./knowledge-contract.js";

export type AttentionKind = "blocker" | "permission" | "decision" | "input" | "failure";
export const attentionLabels: Record<AttentionKind, string> = {
  blocker: "Blocked",
  permission: "Permission",
  decision: "Decision needed",
  input: "Needs input",
  failure: "Failed",
};

/** Recovery signals carry their classifier label as a prefix; native signals are identified by id and text. */
export function attentionKind(signal: Pick<BlockerSignal, "id" | "text">): AttentionKind {
  if (signal.id.endsWith(":native-failure")) return "failure";
  if (signal.id.startsWith("native-interaction:")) return signal.text.startsWith("Native permission or approval needed.") ? "permission" : "input";
  const prefix = /^(blocker|permission|uncertainty):/.exec(signal.text)?.[1];
  return prefix === "permission" ? "permission" : prefix === "uncertainty" ? "decision" : "blocker";
}

/** Jev's reading of what a stalled ending risks (Nudger blocker `consequence`), most serious first. */
export type AttentionConsequence = "money" | "data" | "production" | "priority-product" | "irreversible" | "none";
/**
 * Attention order: consequence first. Rows nobody judged (native requests and failures, endings judged before the
 * question existed) rank above ones Jev judged harmless.
 */
export const consequenceRank: Record<AttentionConsequence | "unknown", number> = { money: 0, data: 1, production: 2, "priority-product": 3, irreversible: 4, unknown: 5, none: 6 };
export const consequenceLabels: Record<AttentionConsequence | "unknown", string | null> = {
  money: "Money at stake", data: "Data at stake", production: "Production at stake", "priority-product": "Priority product", irreversible: "Irreversible", unknown: null, none: null,
};

const words = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
/**
 * Projects the working agreement names as priorities, matched by name inside its priority sentences: the whole name,
 * or for a multi-part name its first and last parts ("studio-website" in "Studio ecosystem: app, website").
 * Null when the agreement names no priority project, so Jev's own `priority-product` reading stands.
 */
export function priorityProjectIds(agreement: string | null | undefined, projects: readonly { id: string; name: string }[]): ReadonlySet<string> | null {
  const clauses = agreement?.match(/\b(?:priorit\w*|matters? most)\b[\s\S]*?(?:\.(?=\s|$)|\n|$)/gi);
  if (!clauses) return null;
  const text = words(clauses.join(" "));
  const matched = new Set<string>();
  for (const project of projects) {
    const parts = words(project.name).trim().split(" ").filter(Boolean);
    if (!parts.length) continue;
    if (text.includes(` ${parts.join(" ")} `) || parts.length > 1 && text.includes(` ${parts[0]} `) && text.includes(` ${parts.at(-1)} `)) matched.add(project.id);
  }
  return matched.size ? matched : null;
}

/**
 * The consequence a row ranks by. Money, data and production stand as Jev read them. When the agreement names
 * priority projects, they decide `priority-product`: a listed project's row is raised to it, an unlisted one claiming it
 * is lowered to `none`. Unjudged rows of a listed project rank as priority products too.
 */
export function effectiveConsequence(jev: AttentionConsequence | undefined, projectId: string, priority: ReadonlySet<string> | null): AttentionConsequence | "unknown" {
  if (jev === "money" || jev === "data" || jev === "production") return jev;
  if (priority?.has(projectId)) return "priority-product";
  if (!jev) return "unknown";
  return priority && jev === "priority-product" ? "none" : jev;
}

const SUMMARY_LIMIT = 180;

/** One readable sentence from a Markdown agent message; the full text stays in the thread. */
export function summarizeAttention(text: string): string {
  const plain = text
    .replace(/^(blocker|permission|uncertainty):\s*/, "")
    .replace(/^Native (permission or approval|user input) needed\.\s*/, "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = /^.+?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain;
  const chosen = sentence.length >= 40 || sentence === plain ? sentence : plain;
  if (chosen.length <= SUMMARY_LIMIT) return chosen;
  const cut = chosen.slice(0, SUMMARY_LIMIT);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 120 ? cut.lastIndexOf(" ") : SUMMARY_LIMIT).trimEnd()}…`;
}
