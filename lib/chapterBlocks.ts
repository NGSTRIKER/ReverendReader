import { ChapterBlock } from "@/types/novel";

const MAX_BLOCKS_PER_CHAPTER = 1200;
const MAX_TEXT_LENGTH = 15000;

export function createBlockId(prefix = "blk"): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Strips the internal conversion delimiters from raw novel.txt chapter text.
 */
export function cleanChapterContent(rawText: string): string {
  const lines = rawText.split("\n");
  let startIndex = 0;

  if (lines[0]?.trim().startsWith("========")) {
    for (let i = 1; i < Math.min(lines.length, 10); i++) {
      if (lines[i]?.trim().startsWith("========")) {
        startIndex = i + 1;
        break;
      }
    }
  }

  return lines.slice(startIndex).join("\n").trim();
}

/**
 * Converts plain chapter text into structured paragraph blocks.
 */
export function textToParagraphBlocks(text: string): ChapterBlock[] {
  if (!text.trim()) return [];
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p, index) => ({
      id: `p_${index + 1}`,
      type: "paragraph" as const,
      text: p,
    }));
}

/**
 * Extracts speakable plain paragraphs for TTS / word counts, ignoring image blocks.
 */
export function blocksToPlainParagraphs(blocks: ChapterBlock[]): string[] {
  const result: string[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph") {
      const t = block.text.trim();
      if (t) result.push(t);
    } else if (block.type === "quote") {
      const t = block.text.trim();
      if (t) result.push(t);
    } else if (block.type === "poem") {
      const joined = block.lines.map((l) => l.trim()).filter(Boolean).join("\n");
      if (joined) result.push(joined);
    }
  }
  return result;
}

const ALLOWED_IMAGE_EXT_RE = /\.(webp|png|jpe?g|gif)$/i;

/**
 * Validates and sanitizes an image URL to allow only trusted HTTPS Supabase Storage
 * URLs (pinned to the configured Supabase host) or normalized /images/ paths.
 */
export function isTrustedChapterImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return false;

  if (trimmed.startsWith("/images/")) {
    if (trimmed.includes("?") || trimmed.includes("#")) return false;
    try {
      const parsedLocal = new URL(trimmed, "https://safe.invalid");
      return (
        parsedLocal.origin === "https://safe.invalid" &&
        parsedLocal.pathname.startsWith("/images/") &&
        !parsedLocal.pathname.includes("..") &&
        ALLOWED_IMAGE_EXT_RE.test(parsedLocal.pathname)
      );
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.search || parsed.hash) return false;
    const supabaseHost = process.env.NEXT_PUBLIC_SUPABASE_URL
      ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname
      : null;
    if (!supabaseHost || parsed.hostname !== supabaseHost) {
      return false;
    }
    return (
      parsed.pathname.startsWith("/storage/v1/object/public/chapter-art/") &&
      ALLOWED_IMAGE_EXT_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Sanitizes untrusted/client-submitted blocks before saving or rendering.
 */
export function sanitizeChapterBlocks(input: unknown): ChapterBlock[] {
  if (!Array.isArray(input)) {
    throw new Error("Chapter blocks must be an array.");
  }
  if (input.length > MAX_BLOCKS_PER_CHAPTER) {
    throw new Error(`Chapter cannot exceed ${MAX_BLOCKS_PER_CHAPTER} blocks.`);
  }

  const sanitized: ChapterBlock[] = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id.trim().slice(0, 64)
        : createBlockId(`b${i + 1}`);

    if (item.type === "paragraph") {
      const text = typeof item.text === "string" ? item.text.trim().slice(0, MAX_TEXT_LENGTH) : "";
      if (!text) continue;
      sanitized.push({ id, type: "paragraph", text });
    } else if (item.type === "quote") {
      const text = typeof item.text === "string" ? item.text.trim().slice(0, MAX_TEXT_LENGTH) : "";
      if (!text) continue;
      const speaker =
        typeof item.speaker === "string" && item.speaker.trim()
          ? item.speaker.trim().slice(0, 160)
          : undefined;
      sanitized.push({ id, type: "quote", text, ...(speaker ? { speaker } : {}) });
    } else if (item.type === "poem") {
      const lines = Array.isArray(item.lines)
        ? item.lines
            .filter((l): l is string => typeof l === "string")
            .map((l) => l.trim().slice(0, 500))
            .filter(Boolean)
            .slice(0, 200)
        : [];
      if (lines.length === 0) continue;
      const title =
        typeof item.title === "string" && item.title.trim()
          ? item.title.trim().slice(0, 160)
          : undefined;
      sanitized.push({ id, type: "poem", lines, ...(title ? { title } : {}) });
    } else if (item.type === "image") {
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!isTrustedChapterImageUrl(url)) {
        throw new Error("Invalid or untrusted image URL in chapter block.");
      }
      const alt =
        typeof item.alt === "string" && item.alt.trim()
          ? item.alt.trim().slice(0, 300)
          : "Chapter illustration";
      const caption =
        typeof item.caption === "string" && item.caption.trim()
          ? item.caption.trim().slice(0, 500)
          : undefined;
      const width =
        typeof item.width === "number" && Number.isFinite(item.width) && item.width > 0
          ? Math.round(item.width)
          : undefined;
      const height =
        typeof item.height === "number" && Number.isFinite(item.height) && item.height > 0
          ? Math.round(item.height)
          : undefined;
      sanitized.push({
        id,
        type: "image",
        url,
        alt,
        ...(caption ? { caption } : {}),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
      });
    }
  }

  return sanitized;
}
