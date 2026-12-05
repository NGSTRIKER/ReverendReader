import fs from "fs";
import path from "path";
import { unstable_cache } from "next/cache";
import { createClient as createSupabaseJsClient } from "@supabase/supabase-js";
import { ChapterBlock, ChapterMetadata, NovelEdition } from "@/types/novel";
import { EDITION_ASSET_MAP } from "@/lib/editions";
import { cleanChapterContent } from "@/lib/chapterBlocks";
import { getOptionalSupabaseEnv } from "@/lib/supabase/config";

export interface ChapterOverrideRecord {
  edition: NovelEdition;
  chapter_id: number;
  title: string;
  blocks: ChapterBlock[];
  version: number;
  updated_by_username: string | null;
  updated_at: string;
}

export function getChapterCacheTag(edition: NovelEdition, chapterId: number): string {
  return `chapter-${edition}-${chapterId}`;
}

async function fetchOverrideFromSupabase(
  edition: NovelEdition,
  chapterId: number
): Promise<ChapterOverrideRecord | null> {
  const env = getOptionalSupabaseEnv();
  if (!env) return null;

  const client = createSupabaseJsClient(env.url, env.key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client
    .from("chapter_overrides")
    .select("edition, chapter_id, title, blocks, version, updated_by_username, updated_at")
    .eq("edition", edition)
    .eq("chapter_id", chapterId)
    .maybeSingle();

  if (error) {
    // Throw so unstable_cache does not negative-cache transient Supabase errors
    throw new Error(`Supabase override fetch failed: ${error.message}`);
  }

  if (!data || !Array.isArray(data.blocks)) {
    return null;
  }

  return data as ChapterOverrideRecord;
}

/**
 * Fetches an edited chapter override with Next.js tag-based caching.
 * Call `revalidateTag(getChapterCacheTag(edition, chapterId))` after saving edits.
 */
export async function getCachedChapterOverrideResult(
  edition: NovelEdition,
  chapterId: number
): Promise<{ override: ChapterOverrideRecord | null; error: boolean }> {
  try {
    const cachedFn = unstable_cache(
      async () => fetchOverrideFromSupabase(edition, chapterId),
      [`chapter-override-${edition}-${chapterId}`],
      {
        tags: [getChapterCacheTag(edition, chapterId), "chapter-overrides"],
        revalidate: 3600,
      }
    );
    const override = await cachedFn();
    return { override, error: false };
  } catch {
    return { override: null, error: true };
  }
}

export async function getCachedChapterOverride(
  edition: NovelEdition,
  chapterId: number
): Promise<ChapterOverrideRecord | null> {
  const { override } = await getCachedChapterOverrideResult(edition, chapterId);
  return override;
}

/**
 * Reads a static chapter byte slice from public/novel*.txt directly on the server.
 */
export function readBaseChapterText(
  chapter: ChapterMetadata,
  edition: NovelEdition = "en"
): string | null {
  if (
    !Number.isInteger(chapter.startByte) ||
    chapter.startByte < 0 ||
    !Number.isInteger(chapter.length) ||
    chapter.length <= 0 ||
    chapter.length > 2_000_000
  ) {
    return null;
  }
  const fileName = EDITION_ASSET_MAP[edition].novelFile;
  const novelPath = path.join(process.cwd(), "public", fileName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(novelPath, "r");
    const len = chapter.length;
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, chapter.startByte);
    return cleanChapterContent(buf.subarray(0, bytesRead).toString("utf-8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}
