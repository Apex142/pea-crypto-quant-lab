import { withPeaRoute } from "@/lib/db/pea-state";
import { NextResponse } from "next/server";
import os from "os";
import path from "path";
import { backupDatabase, getDb } from "@/lib/db/client";
import { verifyMutationRequest } from "@/lib/security/api-auth";

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const db = getDb();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const baseDir =
      process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME
        ? path.join(os.tmpdir(), "pea-backups")
        : path.join(process.cwd(), "data", "backups");
    const targetPath = path.join(baseDir, `invest-backup-${stamp}.db`);
    const created = backupDatabase(db, targetPath);
    return NextResponse.json({ ok: true, backupPath: created });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur backup VACUUM INTO" },
      { status: 500 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
