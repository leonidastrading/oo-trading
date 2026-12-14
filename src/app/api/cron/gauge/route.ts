import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// The 0DTE premium gauge is switched off: no Schwab calls. Answers 200 so an outside scheduler still pointed here
// doesn't report failures (delete that job, e.g. on cron-job.org). Saved gauge rows stay in KV.
export function GET() {
  return NextResponse.json({ disabled: true, note: "0DTE premium gauge removed; nothing captured" });
}
