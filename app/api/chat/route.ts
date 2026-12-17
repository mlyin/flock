import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { getWebChatHistory, sendWebChatMessage } from "@/lib/sms-server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_FILES = 8;
const MAX_FILE_BYTES = 18 * 1024 * 1024;

export async function GET() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "You're signed out." }, { status: 401 });
  }

  try {
    const history = await getWebChatHistory(user.id, 80);
    return NextResponse.json(history, {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not load chat history." },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "You're signed out." }, { status: 401 });
  }

  try {
    const contentType = request.headers.get("content-type") ?? "";
    let body = "";
    let mirrorToSms = false;
    const files: Array<{ data: Buffer; contentType: string; filename: string }> = [];

    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      body = String(form.get("body") ?? "");
      mirrorToSms = String(form.get("mirrorToSms") ?? "") === "true";

      const rawFiles = form.getAll("files");
      for (const entry of rawFiles.slice(0, MAX_FILES)) {
        if (!(entry instanceof File) || entry.size === 0) continue;
        if (entry.size > MAX_FILE_BYTES) {
          return NextResponse.json(
            { error: `${entry.name || "Photo"} is too large (max 18 MB).` },
            { status: 400 }
          );
        }
        const ab = await entry.arrayBuffer();
        files.push({
          data: Buffer.from(ab),
          contentType: entry.type || "image/jpeg",
          filename: entry.name || "photo.jpg",
        });
      }
    } else {
      const json = (await request.json().catch(() => ({}))) as {
        body?: unknown;
        mirrorToSms?: unknown;
      };
      body = typeof json.body === "string" ? json.body : "";
      mirrorToSms = json.mirrorToSms === true;
    }

    const result = await sendWebChatMessage({
      userId: user.id,
      body,
      files,
      mirrorToSms,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    return NextResponse.json(result, {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to send message." },
      { status: 500 }
    );
  }
}
