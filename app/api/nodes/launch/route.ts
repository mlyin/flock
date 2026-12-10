import { NextResponse, type NextRequest } from "next/server";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import { nodeTicketSigningSecret, signNodeLaunchTicket } from "@/lib/vault-server";

export const dynamic = "force-dynamic";

/**
 * Seamless cloud-browser launch redirect.
 *
 * Verifies the seller's Supabase session, looks up their browser node, stamps
 * `last_opened_at`, mints a short-lived HMAC-SHA256 `flock_ticket`, and
 * redirects straight to `https://nodes.sellonflock.com/n/<slug>/?flock_ticket=...`.
 *
 * Paired with Caddy `forward_auth` -> `/api/nodes/verify`, this removes the
 * raw browser HTTP Basic Auth popup (`Sign in https://nodes.sellonflock.com`).
 */
export async function GET(request: NextRequest) {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    const login = new URL("/login", request.url);
    login.searchParams.set("next", "/settings");
    return NextResponse.redirect(login);
  }

  const { data: node } = await supabase
    .from("nodes")
    .select("id, slug, url, status")
    .eq("user_id", user.id)
    .in("status", ["ready", "paused"])
    .maybeSingle();

  if (!node?.url || !node?.slug) {
    return NextResponse.redirect(new URL("/settings", request.url));
  }

  await supabaseAdmin()
    .from("nodes")
    .update({ last_opened_at: new Date().toISOString() })
    .eq("id", node.id)
    .eq("user_id", user.id);

  const target = new URL(node.url as string);
  const secret = nodeTicketSigningSecret();
  if (secret) {
    const ticket = signNodeLaunchTicket({
      slug: node.slug as string,
      userId: user.id,
      secret,
      ttlSeconds: 600,
    });
    target.searchParams.set("flock_ticket", ticket);
  }

  return NextResponse.redirect(target, {
    headers: { "cache-control": "no-store" },
  });
}
