import type { SupabaseClient, User } from "@supabase/supabase-js";
import { StaffRole } from "@/types/novel";

export function normalizeDiscordUsername(raw?: string | null): string {
  if (!raw) return "";
  return raw.trim().replace(/^@+/, "").replace(/#0$/, "").toLowerCase();
}

export function extractUserDiscordUsername(
  user: User | null | undefined,
  profileUsername?: string | null
): string {
  if (!user) return "";
  const meta = user.user_metadata || {};
  const candidates = [
    typeof meta.preferred_username === "string" ? meta.preferred_username : null,
    typeof meta.user_name === "string" ? meta.user_name : null,
    typeof meta.full_name === "string" ? meta.full_name : null,
    typeof meta.name === "string" ? meta.name : null,
    typeof meta.custom_claims?.username === "string" ? meta.custom_claims.username : null,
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

  const username = extractUserDiscordUsername(user);
  if (isEnvBootstrapAdmin(username)) {
    return "admin";
  }

  return null;
}
