/**
 * Validates and sanitizes redirect destination paths to prevent Open Redirect attacks.
 * Rejects control characters (WHATWG tab/newline stripping) and validates via URL parsing.
 */
export function getSafeRedirectUrl(target: string | null | undefined, defaultPath = "/"): string {
  if (!target) return defaultPath;

  const trimmed = target.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return defaultPath;
  }

  try {
    const decoded = decodeURIComponent(trimmed);
    if (/[\x00-\x1f\x7f]/.test(decoded) || decoded.includes("\\")) {
      return defaultPath;
    }

    if (
      decoded.startsWith("/") &&
      !decoded.startsWith("//") &&
      !decoded.startsWith("/\\")
    ) {
      const parsed = new URL(trimmed, "https://safe.invalid");
      if (parsed.origin === "https://safe.invalid" && parsed.pathname.startsWith("/")) {
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    }
  } catch {
    // Malformed URI component or URL
  }

  return defaultPath;
}
