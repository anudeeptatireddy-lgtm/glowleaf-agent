// Edge suite 2 / layer: real-world roster data flowing into outbound mail.
// The guard (G4/G5/G6/G14) scans the whole body, but the body includes text a
// human typed into the roster — creator names, campaign names, deliverables. A
// creator called "Max", a campaign called "Budget Bites" or "Launch 2" must not
// make every offer to them silently BLOCKED (blocked rows are never retried).

import { describe, expect, it } from "vitest";
import { addInvitation, blocked, tick, world } from "./harness/edgeKit.js";

type Case = { label: string; inv: Record<string, unknown>; others?: Record<string, unknown>[]; bodyHas?: string };

const CASES: Case[] = [
  { label: "creator named Max (banned word 'max')", inv: { creator_name: "Max" }, bodyHas: "Max" },
  { label: "campaign 'Max Protein Launch'", inv: { campaign: "Max Protein Launch" } },
  { label: "campaign 'Budget Bites' (banned word 'budget')", inv: { campaign: "Budget Bites" } },
  { label: "campaign 'Cap Collection' (banned word 'cap')", inv: { campaign: "Cap Collection" } },
  { label: "campaign 'Roster Reveal' (banned word 'roster')", inv: { campaign: "Roster Reveal" } },
  { label: "campaign 'None Left Behind' (placeholder word)", inv: { campaign: "None Left Behind" } },
  { label: "campaign 'Skin <3 Summer' (angle bracket)", inv: { campaign: "Skin <3 Summer" } },
  { label: "campaign 'Mom > Dad' (angle bracket)", inv: { campaign: "Mom > Dad" } },
  { label: "campaign with a rupee figure '₹999 Store Launch'", inv: { campaign: "₹999 Store Launch" } },
  { label: "deliverables mention a fee '1 reel (₹5000 value gift)'", inv: { deliverables: "1 reel (₹5000 value gift)" } },
  {
    label: "campaign 'Launch 2' while another invitation is campaign 'Launch'",
    inv: { campaign: "Launch 2", creator_name: "Dev" },
    others: [{ campaign: "Launch", creator_name: "Tara" }],
  },
  {
    label: "creator 'Amit Kumar' while another creator is 'Amit'",
    inv: { creator_name: "Amit Kumar", campaign: "Diwali" },
    others: [{ creator_name: "Amit", campaign: "Holi" }],
  },
  { label: "unicode name 'रिया शर्मा'", inv: { creator_name: "रिया शर्मा" } },
  { label: "emoji name 'Riya ✨'", inv: { creator_name: "Riya ✨" } },
  { label: "apostrophe name \"D'Souza\"", inv: { creator_name: "D'Souza" } },
  { label: "very long creator name (150 chars)", inv: { creator_name: "Riya ".repeat(30).trim() } },
  { label: "campaign 'AT&T Fibre' (ampersand)", inv: { campaign: "AT&T Fibre" } },
  { label: "campaign in quotes 'The \"Glow\" Edit'", inv: { campaign: 'The "Glow" Edit' } },
];

describe("roster data never silently blocks an offer", () => {
  it.each(CASES.map((c, i) => [i, c.label, c] as const))("#%i %s", async (_i, _label, c) => {
    const w = world();
    const mine = addInvitation(w, { phase: "QUEUED", invite_id: "INV-MINE", ...c.inv });
    for (const [k, o] of (c.others ?? []).entries()) addInvitation(w, { phase: "OFFERED", invite_id: `INV-OTHER${k}`, ...o });
    await tick(w);

    const b = blocked(w).map((o: any) => `${o.kind}: ${o.last_error ?? o.error ?? o.block_reason ?? ""}`);
    expect(b, `blocked: ${JSON.stringify(b)}`).toHaveLength(0);
    const sent = w.mail.sent.find((m) => m.subject.includes("[INV-MINE]"));
    expect(sent, "the offer was sent").toBeTruthy();
    expect(w.db.invitations.find((i: any) => i.invite_id === mine.invite_id)?.phase).toBe("OFFERED");
    if (c.bodyHas) expect(sent!.body).toContain(c.bodyHas);
  });
});
