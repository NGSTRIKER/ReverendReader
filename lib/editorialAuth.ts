import type { SupabaseClient, User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import { StaffRole } from "@/types/novel";

export function normalizeDiscordUsername(raw?: string | null): string {
  if (!raw) return "";
  return raw.trim().replace(/^@+/, "").replace(/#0$/, "").toLowerCase();
}

/**
 * Extracts the verified Discord handle strictly from immutable OAuth identity_data
 * (never from client-editable user_metadata).
 */
export function extractUserDiscordUsername(
  user: User | null | undefined,
  profileUsername?: string | null
): string {
  if (!user) return "";
  const discordIdentity = user.identities?.find((i) => i.provider === "discord");
  const idData = (discordIdentity?.identity_data || {}) as Record<string, unknown>;
  const candidates = [
    typeof idData.preferred_username === "string" ? idData.preferred_username : null,
    typeof idData.user_name === "string" ? idData.user_name : null,
    typeof idData.full_name === "string" ? idData.full_name : null,
    typeof idData.name === "string" ? idData.name : null,
    profileUsername,
  ];
  for (const c of candidates) {
    const normalized = normalizeDiscordUsername(c);
    if (normalized) return normalized;
  }
  return "";
}

export function isEnvBootstrapAdmin(discordUsername: string): boolean {
  if (!discordUsername) return false;
  const raw = process.env.ADMIN_DISCORD_USERNAMES || "";
  if (!raw.trim()) return false;
  const list = raw
    .split(",")
    .map((x) => normalizeDiscordUsername(x))
    .filter(Boolean);
  return list.includes(normalizeDiscordUsername(discordUsername));
}

export async function getStaffRoleForUser(
  supabase: SupabaseClient,
  user: User | null | undefined
): Promise<StaffRole | null> {
  if (!user) return null;

  try {
    const { data, error } = await supabase.rpc("current_editorial_role");
    if (!error && typeof data === "string") {
      if (data === "admin" || data === "moderator" || data === "translator" || data === "artist") {
        return data;
      }
    }
  } catch {
    // Gracefully fall back if migration hasn't been applied yet
  }

  // Only allow bootstrap env admin check when verified via Discord OAuth identity
  const discordIdentity = user.identities?.find((i) => i.provider === "discord");
  if (discordIdentity) {
    const username = extractUserDiscordUsername(user);
    if (isEnvBootstrapAdmin(username)) {
      return "admin";
    }
  }

  return null;
}

/**
 * Validates that state-changing requests originate from the same host (CSRF guard).
 */
export function verifySameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const expectedHost =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host");
  if (!expectedHost) return false;
  try {
    return new URL(origin).host.toLowerCase() === expectedHost.toLowerCase();
  } catch {
    return false;
  }
}
