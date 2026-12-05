import type { SupabaseClient, User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import { StaffRole } from "@/types/novel";
import { getSafeBaseOrigin } from "@/lib/auth/origin";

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
 * Validates that state-changing requests originate from an allowed same-origin host (CSRF guard).
 * Fails closed when neither Origin nor Referer is present or when Sec-Fetch-Site is not same-origin.
 */
export function verifySameOrigin(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") return false;

  const safeBase = getSafeBaseOrigin(
    request.url,
    request.headers.get("x-forwarded-host")
  );
  let safeOrigin: string;
  try {
    safeOrigin = new URL(safeBase).origin.toLowerCase();
  } catch {
    return false;
  }

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).origin.toLowerCase() === safeOrigin;
    } catch {
      return false;
    }
  }

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin.toLowerCase() === safeOrigin;
    } catch {
      return false;
    }
  }

  return false;
}

export function isJsonContentType(request: NextRequest): boolean {
  const ct = request.headers.get("content-type")?.toLowerCase() || "";
  return ct === "application/json" || ct.startsWith("application/json;");
}
