import { NextResponse } from "next/server";
import path from "path";
import { backupDatabase, getDb } from "@/lib/db/client";

export async function POST() {
  try {
    const db = getDb();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const targetPath = path.join(process.cwd(), "data", "backups", `invest-backup-${stamp}.db`);
    const created = backupDatabase(db, targetPath);
    return NextResponse.json({ ok: true, backupPath: created });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur backup VACUUM INTO" },
      { status: 500 }
    );
  }
}
