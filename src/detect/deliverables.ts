// Did the creator mention more of something than we offered? "Yes, 8000 for 2 reels" is not a plain yes to
// "8000 for 1 reel": it is a counter on the deliverables, and must go to a person, not be confirmed as written.

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const QUANTITY_RE = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:x\s*)?(reels?|videos?|posts?|stor(?:y|ies)|shorts?|tiktoks?|carousels?|vlogs?)\b/gi;

function noun(raw: string): string {
  const n = raw.toLowerCase();
  return n.startsWith("stor") ? "story" : n.replace(/s$/, "");
}

/** noun -> the largest count said with a number ("2 reels", "two stories"). */
function counts(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(QUANTITY_RE)) {
    const q = /^\d/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1].toLowerCase()];
    const n = noun(m[2]);
    out.set(n, Math.max(out.get(n) ?? 0, q));
  }
  return out;
}

/** True when the creator names a number of reels/videos/posts/stories larger than what the invitation offers (no number in ours counts as one). */
export function deliverableCountChanged(creatorText: string, offered: string | undefined | null): boolean {
  const theirs = counts(creatorText);
  if (theirs.size === 0) return false;
  const ours = counts(offered ?? "");
  const ourText = (offered ?? "").toLowerCase();
  for (const [n, q] of theirs) {
    const have = ours.get(n) ?? (new RegExp(`\\b${n === "story" ? "stor(?:y|ies)" : n + "s?"}\\b`).test(ourText) || !offered ? 1 : 0);
    if (q > have) return true;
  }
  return false;
}
