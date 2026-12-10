import { NextResponse, type NextRequest } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * Lightweight authenticated garment search for the global ⌘K command palette.
 * Runs strictly under supabaseServer() so Postgres RLS enforces tenant isolation.
 */
export async function GET(request: NextRequest) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ items: [] }, { status: 401 });
  }

  const raw = (request.nextUrl.searchParams.get("q") ?? "").trim();
  if (!raw) {
    const { data } = await supabase
      .from("items")
      .select("id, sku, title, brand, status, review_state, list_price")
      .order("created_at", { ascending: false })
      .limit(6);
    return NextResponse.json({ items: data ?? [] }, { headers: { "cache-control": "no-store" } });
  }

  // Strip PostgREST filter syntax characters before passing to ilike `.or(...)`.
  const safe = raw.replace(/[,()%*\\]/g, " ").trim().slice(0, 80);
  if (!safe) {
    return NextResponse.json({ items: [] }, { headers: { "cache-control": "no-store" } });
  }

  const pattern = `%${safe}%`;
  const { data, error } = await supabase
    .from("items")
    .select("id, sku, title, brand, status, review_state, list_price")
    .or(
      `sku.ilike.${pattern},title.ilike.${pattern},brand.ilike.${pattern},category.ilike.${pattern},color.ilike.${pattern}`
    )
    .order("created_at", { ascending: false })
    .limit(8);

  if (error) {
    return NextResponse.json({ items: [], error: error.message }, { status: 500 });
  }

  return NextResponse.json({ items: data ?? [] }, { headers: { "cache-control": "no-store" } });
}
