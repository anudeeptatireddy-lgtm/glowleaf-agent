import type { VercelRequest, VercelResponse } from "@vercel/node";
import { dbClient } from "./_client.js";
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
  const resolvedUploader = typeof uploader === "string" && uploader.trim() ? uploader.trim() : config.uploaders[0];
  if (!resolvedUploader) {
    res.status(400).json({ error: "uploader is required (no UPLOADERS configured to default to)" });
    return;
  }

  const client = dbClient() as unknown as Parameters<typeof ingestRun>[0]["client"];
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
    res.status(200).json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
