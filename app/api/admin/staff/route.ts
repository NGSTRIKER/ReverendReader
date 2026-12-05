import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  extractUserDiscordUsername,
  getStaffRoleForUser,
  isEnvBootstrapAdmin,
  isJsonContentType,
  normalizeDiscordUsername,
  verifySameOrigin,
} from "@/lib/editorialAuth";
import { StaffRole } from "@/types/novel";

const VALID_ROLES = new Set<StaffRole>(["admin", "moderator", "translator", "artist"]);

async function ensureAdminAccess() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: NextResponse.json({ error: "Sign in required." }, { status: 401 }) };
  }

  const role = await getStaffRoleForUser(supabase, user);
  const callerUsername = extractUserDiscordUsername(user);
  if (role !== "admin") {
    return { error: NextResponse.json({ error: "Admin privileges required." }, { status: 403 }) };
  }

  // If caller is a bootstrap env admin not yet recorded in staff_roles, ensure row exists
  if (isEnvBootstrapAdmin(callerUsername)) {
    await supabase
      .from("staff_roles")
      .upsert(
        {
          discord_username: callerUsername,
          user_id: user.id,
          role: "admin",
          added_by: user.id,
          added_by_username: callerUsername,
        },
        { onConflict: "discord_username", ignoreDuplicates: true }
      );
  }

  return { supabase, user, callerUsername };
}

export async function GET() {
  const auth = await ensureAdminAccess();
  if ("error" in auth) return auth.error;

  const { data, error } = await auth.supabase
    .from("staff_roles")
    .select("id, discord_username, user_id, role, added_by_username, created_at, updated_at")
    .order("created_at", { ascending: false });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ staff: data || [] });
}

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) {
    return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
  }
  if (!isJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json." }, { status: 415 });
  }
  const auth = await ensureAdminAccess();
  if ("error" in auth) return auth.error;

  let body: { discordUsername?: string; role?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const username = normalizeDiscordUsername(body.discordUsername);
  const role = (body.role || "moderator") as StaffRole;

  if (!username || username.length < 2 || username.length > 64 || !/^[a-z0-9._-]+$/.test(username)) {
    return NextResponse.json(
      { error: "Enter a valid Discord username (letters, numbers, dots, underscores, hyphens)." },
      { status: 400 }
    );
  }

  if (!VALID_ROLES.has(role)) {
    return NextResponse.json({ error: "Invalid staff role." }, { status: 400 });
  }

  const { data, error } = await auth.supabase
    .from("staff_roles")
    .upsert(
      {
        discord_username: username,
        role,
        added_by: auth.user.id,
        added_by_username: auth.callerUsername || "admin",
      },
      { onConflict: "discord_username" }
    )
    .select("id, discord_username, user_id, role, added_by_username, created_at, updated_at")
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ member: data });
}

export async function DELETE(request: NextRequest) {
  if (!verifySameOrigin(request)) {
    return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
  }
  const auth = await ensureAdminAccess();
  if ("error" in auth) return auth.error;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Missing staff ID." }, { status: 400 });
  }

  const { data: target } = await auth.supabase
    .from("staff_roles")
    .select("id, user_id, discord_username")
    .eq("id", id)
    .maybeSingle();

  if (target && (target.user_id === auth.user.id || target.discord_username === auth.callerUsername)) {
    return NextResponse.json(
      { error: "You cannot remove your own admin access." },
      { status: 400 }
    );
  }

  const { error } = await auth.supabase.from("staff_roles").delete().eq("id", id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
