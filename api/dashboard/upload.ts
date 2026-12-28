import type { VercelRequest, VercelResponse } from "@vercel/node";
import { waitUntil } from "@vercel/functions";
import { runTickOnce } from "../../src/sched/runTickOnce.js";
import { sql } from "../../src/store/db.js";
import { ingestRun } from "../../src/ingest/ingestRun.js";
import { config } from "../../src/config.js";

// Upload-and-validate for the dashboard: same ingestRun() used by `npm run
// cli -- ingest`, just fed a base64 file body over JSON instead of a local
// path. Body: { filename, uploader, fileBase64 }.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only" });
    return;
  }
  const { uploader, fileBase64 } = (req.body ?? {}) as { filename?: string; uploader?: string; fileBase64?: string };
  if (!fileBase64 || typeof fileBase64 !== "string") {
    res.status(400).json({ error: "fileBase64 is required" });
    return;
  }
  // The dashboard has no login (an explicit, informed choice — see README),
  // so the request body's `uploader` field is attacker-controlled input, not
  // an authenticated identity. `uploader` ends up in runs.uploader and is
  // later trusted elsewhere (e.g. reliability.ts's kill-switch sender check
  // matches against config.uploaders) — accepting an arbitrary string here
  // would let anyone impersonate a configured uploader's identity in those
  // records. Only an UPLOADERS-listed value (or, with none given, the
  // configured default) may be recorded; the default itself only exists
  // because UPLOADERS is non-empty, so this can never silently accept
  // unconfigured input.
  const requested = typeof uploader === "string" ? uploader.trim().toLowerCase() : "";
  const resolvedUploader = requested
    ? config.uploaders.find((u) => u === requested)
    : config.uploaders[0];
  if (!resolvedUploader) {
    res.status(requested ? 403 : 400).json({
      error: requested
        ? "uploader is not in the configured UPLOADERS allowlist"
        : "uploader is required (no UPLOADERS configured to default to)",
    });
    return;
  }

  // ingestRun's NeonLike interface needs `.transaction`, which neon()'s
  // returned function carries natively — unlike the dashboard/_client.ts
  // wrapper the other dashboard routes use (which exists only to normalize
  // the plain `(text, params) => rows` call shape and strips `.transaction`
  // off in the process). Using that wrapper here silently typed-cast past a
  // missing method and only failed at runtime on the first real upload.
  const client = sql() as unknown as Parameters<typeof ingestRun>[0]["client"];
  try {
    const outcome = await ingestRun({
      client,
      fileBuffer: Buffer.from(fileBase64, "base64"),
      uploader: resolvedUploader,
      now: new Date(),
      config: {
        minLeadDays: config.minLeadDays,
        feeHardMax: config.feeHardMax,
        maxToStdRatio: config.maxToStdRatio,
        maxInvitations: config.maxInvitations,
        mailUser: config.mailUser,
      },
    });
    // Send the first offers (or the roster's error report) now instead of at the scheduler's next ping. It runs after
    // the response, and anything it does not finish is picked up by the scheduler.
    if (outcome.kind === "ACCEPTED" || outcome.kind === "BLOCKED") {
      waitUntil(runTickOnce({ force: true }).catch((err) => console.error("[upload] first tick failed:", (err as Error).message)));
    }
    res.status(200).json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
