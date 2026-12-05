import fs from "fs";
import path from "path";
import { Metadata } from "next";
import { cookies } from "next/headers";
import { ManifestData, ChapterPayload, NovelEdition, StaffRole } from "@/types/novel";
import { EDITION_ASSET_MAP, parseNovelEdition } from "@/lib/editions";
import { ReaderInterface, InitialChapterInfo } from "@/components/reader/ReaderInterface";
import { resolveSettingsFromCookies } from "@/lib/storage";
import { textToParagraphBlocks } from "@/lib/chapterBlocks";
import { getCachedChapterOverride, readBaseChapterText } from "@/lib/chapterOverrides";
import { getStaffRoleForUser } from "@/lib/editorialAuth";
import { createClient } from "@/lib/supabase/server";
import { SEO_KEYWORDS } from "@/lib/seo";

export const metadata: Metadata = {
  title: "Read Reverend Insanity (RI) Online Free",
  description:
    "Read all 2,334 chapters of Reverend Insanity (RI) by Gu Zhenren online free with adjustable typography, light and dark themes, bookmarks, and synced progress.",
  keywords: SEO_KEYWORDS,
  alternates: {
    canonical: "/read",
  },
  openGraph: {
    title: "Read Reverend Insanity (RI) Online Free — Chapter Reader",
    description:
      "Ad-free chapter reader for Reverend Insanity (Gu Zhenren / 蛊真人) in English, Chinese raw (2,334 chapters), and Arabic (466 chapters).",
    url: "/read",
    type: "book",
    images: ["/opengraph-image"],
  },
};

// In-memory cached manifests on the server
const cachedServerManifests: Partial<Record<NovelEdition, ManifestData>> = {};

function getServerManifest(edition: NovelEdition = "en"): ManifestData {
  const cached = cachedServerManifests[edition];
  if (cached) return cached;

  const manifestPath = path.join(process.cwd(), "public", EDITION_ASSET_MAP[edition].manifestFile);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Chapters manifest (${edition}) not found at ${manifestPath}`);
  }
  const raw = fs.readFileSync(manifestPath, "utf-8");
  const parsed = JSON.parse(raw) as ManifestData;
  cachedServerManifests[edition] = parsed;
  return parsed;
}

interface ReadPageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function ReadPage({ searchParams }: ReadPageProps) {
  const resolvedParams = await searchParams;
  const cookieStore = await cookies();
  const rawLangParam = resolvedParams.lang || resolvedParams.edition;
  const cookieEdition = cookieStore.get("reverend_reader_edition")?.value;
  const initialEdition: NovelEdition = rawLangParam
    ? parseNovelEdition(rawLangParam)
    : parseNovelEdition(cookieEdition);
  const manifest = getServerManifest(initialEdition);

  const firstAvailableChapterId = manifest.chapters[0]?.id ?? 1;
  const hasValidChapterId = (id: number) => manifest.chapters.some((c) => c.id === id);

  const rawChapterParam = resolvedParams.c || resolvedParams.id;
  let initialChapterId = firstAvailableChapterId;
  let hasExplicitValidChapter = false;
  let initialScroll: number | undefined;
  let initialVersion: number | undefined;
  let initialUserId: string | undefined;
  let initialStaffRole: StaffRole | null = null;
  let cloudChapterId: number | undefined;
  let cloudScroll: number | undefined;

  if (typeof rawChapterParam === "string") {
    const parsed = parseInt(rawChapterParam, 10);
    if (!isNaN(parsed) && hasValidChapterId(parsed)) {
      initialChapterId = parsed;
      hasExplicitValidChapter = true;
    }
  }

  // Fetch the authenticated user's version even when a chapter was explicitly
  // selected. The version is the CAS baseline; chapter navigation still wins.
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (user) {
      initialUserId = user.id;
      const [{ data: progress, error }, resolvedRole] = await Promise.all([
        supabase
          .from("reading_progress")
          .select("*")
          .eq("user_id", user.id)
          .maybeSingle(),
        getStaffRoleForUser(supabase, user),
      ]);
      initialStaffRole = resolvedRole;

      if (!error) {
        initialVersion = progress?.version ?? 0;
        if (progress?.chapter_id) {
          const parsed = parseInt(progress.chapter_id, 10);
          if (!isNaN(parsed) && hasValidChapterId(parsed)) {
            cloudChapterId = parsed;
            cloudScroll = progress.scroll_position;
          }
        }
      }
    }
  } catch {
    // Public reading remains available if auth or the progress query is unavailable.
  }

  if (typeof rawChapterParam !== "string" && cloudChapterId !== undefined) {
    initialChapterId = cloudChapterId;
    initialScroll = cloudScroll;
  } else if (typeof rawChapterParam !== "string" && !hasExplicitValidChapter) {
    const lastReadCookie = cookieStore.get("reverend_last_read")?.value;
    if (lastReadCookie) {
      const parsedLast = parseInt(lastReadCookie, 10);
      if (!isNaN(parsedLast) && hasValidChapterId(parsedLast)) {
        initialChapterId = parsedLast;
      }
    }
  }

  // If explicit scroll parameter is passed in URL (e.g. /read?id=5&scroll=0.45)
  if (typeof resolvedParams.scroll === "string") {
    const parsedScroll = parseFloat(resolvedParams.scroll);
    if (!isNaN(parsedScroll) && parsedScroll >= 0 && parsedScroll <= 1) {
      initialScroll = parsedScroll;
    }
  }

  // Get current chapter metadata (only ~80 bytes serialized into HTML instead of 520KB)
  const chapterMeta =
    manifest.chapters.find((c) => c.id === initialChapterId) || manifest.chapters[0];
  const initialChapter: InitialChapterInfo = {
    id: chapterMeta.id,
    number: chapterMeta.number,
    title: chapterMeta.title,
    wordCount: chapterMeta.wordCount,
  };

  // Pre-render chapter blocks directly on server (Supabase override if present, else static byte slice)
  const override = await getCachedChapterOverride(initialEdition, chapterMeta.id);
  let initialPayload: ChapterPayload | null = null;
  if (override) {
    initialChapter.title = override.title;
    initialPayload = {
      title: override.title,
      blocks: override.blocks,
      source: "override",
      version: override.version,
      updatedBy: override.updated_by_username,
      updatedAt: override.updated_at,
    };
  } else {
    const baseText = readBaseChapterText(chapterMeta, initialEdition);
    if (baseText !== null) {
      initialPayload = {
        title: chapterMeta.title,
        blocks: textToParagraphBlocks(baseText),
        source: "base",
        version: 0,
        updatedBy: null,
        updatedAt: null,
      };
    }
  }

  // Read and sanitize saved typography settings from server-side cookies
  const { settings: rawSettings, hasLoaded } = resolveSettingsFromCookies(
    (name) => cookieStore.get(name)?.value
  );
  const initialSettings = hasLoaded
    ? rawSettings
    : { ...rawSettings, font: "serif" as const };
  const initialTocOpen = resolvedParams.toc === "1" || resolvedParams.toc === "true";

  return (
    <ReaderInterface
      initialEdition={initialEdition}
      initialChapter={initialChapter}
      totalChapters={manifest.totalChapters}
      initialPayload={initialPayload}
      initialSettings={initialSettings}
      initialScroll={initialScroll}
      initialVersion={initialVersion}
      initialUserId={initialUserId}
      initialStaffRole={initialStaffRole}
      initialTocOpen={initialTocOpen}
    />
  );
}
