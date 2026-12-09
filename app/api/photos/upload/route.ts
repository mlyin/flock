import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { BUCKET, inboxKey } from "@/lib/intake";
import { normalizeImageUpload } from "@/lib/heic";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_BYTES = 20 * 1024 * 1024;

/**
 * Authenticated browser photo upload endpoint used for iPhone HEIC/HEIF files
 * (which need server-side conversion to JPEG before landing in the private
 * `photos` bucket). All writes run under the caller's own Supabase session/RLS.
 */
export async function POST(request: Request) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: "Signed out." }, { status: 401 });
  }

  const form = await request.formData().catch(() => null);
  const entry = form?.get("file");
  if (!(entry instanceof File)) {
    return NextResponse.json({ ok: false, error: "No file uploaded." }, { status: 400 });
  }
  if (entry.size === 0 || entry.size > MAX_BYTES) {
    return NextResponse.json({ ok: false, error: "Photo is empty or exceeds 20 MB." }, { status: 400 });
  }

  try {
    const raw = Buffer.from(await entry.arrayBuffer());
    const { data, contentType, ext } = await normalizeImageUpload(raw, entry.type, entry.name);
    const key = inboxKey(user.id, `${randomUUID()}${ext}`);

    const { error: upErr } = await supabase.storage.from(BUCKET).upload(key, data, {
      contentType,
      upsert: false,
    });
    if (upErr) {
      return NextResponse.json({ ok: false, error: upErr.message }, { status: 400 });
    }

    const { data: row, error: rowErr } = await supabase
      .from("photos")
      .insert({ user_id: user.id, storage_path: key, bytes: data.byteLength })
      .select("id")
      .single();

    if (rowErr || !row) {
      return NextResponse.json(
        { ok: false, error: rowErr?.message ?? "Couldn't register photo." },
        { status: 500 }
      );
    }

    revalidatePath("/add");
    return NextResponse.json({ ok: true, photoId: row.id as string });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to process photo." },
      { status: 400 }
    );
  }
}
