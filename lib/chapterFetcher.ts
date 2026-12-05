import { ChapterPayload, NovelEdition } from "@/types/novel";
import { cleanChapterContent, textToParagraphBlocks } from "@/lib/chapterBlocks";

export { cleanChapterContent };

const payloadCache = new Map<string, ChapterPayload>();

function cachePayload(cacheKey: string, payload: ChapterPayload) {
  if (payloadCache.size > 50) {
    const firstKey = payloadCache.keys().next().value;
    if (firstKey !== undefined) {
      payloadCache.delete(firstKey);
    }
  }
  payloadCache.set(cacheKey, payload);
}

/**
 * Invalidates cached chapter payload after an editorial save or rollback.
 */
export function invalidateChapterCache(edition: NovelEdition, chapterId: number) {
  payloadCache.delete(`${edition}-${chapterId}`);
}

/**
 * Fetches structured chapter payload (Supabase override if present, else static text blocks).
 */
export async function fetchChapterPayload(
  chapter: { id: number },
  edition: NovelEdition = "en",
  options?: { bypassCache?: boolean }
): Promise<ChapterPayload> {
  const cacheKey = `${edition}-${chapter.id}`;
  if (!options?.bypassCache && payloadCache.has(cacheKey)) {
    return payloadCache.get(cacheKey)!;
  }

  const freshParam = options?.bypassCache ? "&_t=" + Date.now() : "";
  const apiRes = await fetch(
    `/api/chapter?id=${chapter.id}&edition=${edition}&format=json${freshParam}`,
    options?.bypassCache ? { cache: "no-store" } : undefined
  );
  if (!apiRes.ok) {
    throw new Error("Couldn't load this chapter right now. Please try again.");
  }

  const data = (await apiRes.json()) as Partial<ChapterPayload>;
  const payload: ChapterPayload = {
    title: typeof data.title === "string" ? data.title : `Chapter ${chapter.id}`,
    blocks: Array.isArray(data.blocks) ? data.blocks : textToParagraphBlocks(""),
    source: data.source === "override" ? "override" : "base",
    version: typeof data.version === "number" ? data.version : 0,
    updatedBy: data.updatedBy ?? null,
    updatedAt: data.updatedAt ?? null,
  };

  cachePayload(cacheKey, payload);
  return payload;
}

/**
 * Preload adjacent chapter into cache in the background for instant navigation.
 */
export function preloadChapter(
  chapter: { id: number } | undefined,
  edition: NovelEdition = "en"
) {
  if (!chapter) return;
  const cacheKey = `${edition}-${chapter.id}`;
  if (payloadCache.has(cacheKey)) return;
  fetchChapterPayload(chapter, edition).catch(() => {});
}
