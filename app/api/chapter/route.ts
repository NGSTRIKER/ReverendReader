import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { ManifestData, NovelEdition } from "@/types/novel";
import { EDITION_ASSET_MAP, parseNovelEdition } from "@/lib/editions";
import { textToParagraphBlocks } from "@/lib/chapterBlocks";
import { getCachedChapterOverride, readBaseChapterText } from "@/lib/chapterOverrides";

const manifestCache: Partial<Record<NovelEdition, { data: ManifestData; cachedAt: number }>> = {};
const novelSizeCache: Partial<Record<NovelEdition, { size: number; cachedAt: number }>> = {};
const NOVEL_SIZE_TTL_MS = 60_000;

async function getNovelSize(novelPath: string, edition: NovelEdition): Promise<number | null> {
  const now = Date.now();
  const cached = novelSizeCache[edition];

  if (cached && now - cached.cachedAt < NOVEL_SIZE_TTL_MS) {
    return cached.size;
  }

  try {
    const stats = await fs.promises.stat(novelPath);
    novelSizeCache[edition] = { size: stats.size, cachedAt: now };
    return stats.size;
  } catch {
    return null;
  }
}

// Best-effort per-instance rate limiter. Serverless instances do not share this
// map, so this is a local abuse throttle, not a deployment-wide quota.
const ipRequestCounts = new Map<string, { count: number; resetAt: number }>();
const MAX_TRACKED_IPS = 10_000;

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const windowMs = 60000;
  const limit = 120;

  const record = ipRequestCounts.get(ip);
  if (!record || now > record.resetAt) {
    if (!record && ipRequestCounts.size >= MAX_TRACKED_IPS) {
      // Drop expired entries first; if still full, evict the earliest expiry.
      for (const [key, value] of ipRequestCounts) {
        if (now > value.resetAt) ipRequestCounts.delete(key);
      }
      if (ipRequestCounts.size >= MAX_TRACKED_IPS) {
        let oldestKey: string | null = null;
        let oldestExpiry = Infinity;
        for (const [key, value] of ipRequestCounts) {
          if (value.resetAt < oldestExpiry) {
            oldestKey = key;
            oldestExpiry = value.resetAt;
          }
        }
        if (oldestKey) ipRequestCounts.delete(oldestKey);
      }
    }
    ipRequestCounts.set(ip, { count: 1, resetAt: now + windowMs });
    return false;
  }

  record.count += 1;
  return record.count > limit;
}

// Clean up expired IP entries every 5 minutes to prevent memory growth
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of ipRequestCounts.entries()) {
    if (now > record.resetAt) {
      ipRequestCounts.delete(ip);
    }
  }
}, 300000).unref?.();

function getManifest(edition: NovelEdition = "en"): ManifestData | null {
  const now = Date.now();
  const cached = manifestCache[edition];
  if (cached && now - cached.cachedAt < 60000) {
    return cached.data;
  }

  const manifestPath = path.join(process.cwd(), "public", EDITION_ASSET_MAP[edition].manifestFile);
  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(manifestPath, "utf-8");
    const parsed = JSON.parse(raw) as ManifestData;
    manifestCache[edition] = { data: parsed, cachedAt: now };
    return parsed;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  // Rate limiting check
  const clientIp =
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ||
    "unknown-ip";

  if (isRateLimited(clientIp)) {
    return NextResponse.json(
      { error: "Too many requests. Please slow down." },
      {
        status: 429,
        headers: {
          "Retry-After": "60",
        },
      }
    );
  }

  const { searchParams } = new URL(request.url);
  const idParam = searchParams.get("id");
  const edition = parseNovelEdition(searchParams.get("edition") || searchParams.get("lang"));
  const format = searchParams.get("format");

  if (!idParam) {
    return NextResponse.json({ error: "Missing chapter ID" }, { status: 400 });
  }

  if (!/^[1-9][0-9]{0,3}$/.test(idParam)) {
    return NextResponse.json({ error: "Invalid chapter ID" }, { status: 400 });
  }
  const chapterId = Number(idParam);

  const manifest = getManifest(edition);
  if (!manifest) {
    return NextResponse.json({ error: "Manifest not found" }, { status: 500 });
  }

  const chapter = manifest.chapters.find((c) => c.id === chapterId);
  if (!chapter) {
    return NextResponse.json({ error: "Chapter not found" }, { status: 404 });
  }

  if (format === "json") {
    const override = await getCachedChapterOverride(edition, chapterId);
    if (override) {
      return NextResponse.json(
        {
          title: override.title,
          blocks: override.blocks,
          source: "override",
          version: override.version,
          updatedBy: override.updated_by_username,
          updatedAt: override.updated_at,
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
          },
        }
      );
    }

    const baseText = readBaseChapterText(chapter, edition);
    if (baseText === null) {
      return NextResponse.json({ error: "Novel asset not found" }, { status: 500 });
    }

    return NextResponse.json(
      {
        title: chapter.title,
        blocks: textToParagraphBlocks(baseText),
        source: "base",
        version: 0,
        updatedBy: null,
        updatedAt: null,
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
        },
      }
    );
  }

  const novelFileName = EDITION_ASSET_MAP[edition].novelFile;
  const novelPath = path.join(process.cwd(), "public", novelFileName);
  const novelSize = await getNovelSize(novelPath, edition);
  if (novelSize === null) {
    return NextResponse.json({ error: "Novel asset not found" }, { status: 500 });
  }

  const start = chapter.startByte;
  const end = Math.min(chapter.endByte - 1, novelSize - 1);

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    start >= novelSize
  ) {
    return NextResponse.json({ error: "Invalid chapter byte range" }, { status: 416 });
  }

  const stream = fs.createReadStream(novelPath, { start, end });
  // Convert Node readable stream to Web ReadableStream
  const webStream = new ReadableStream({
    start(controller) {
      stream.on("data", (chunk) => controller.enqueue(chunk));
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
    cancel() {
      stream.destroy();
    },
  });

  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(end - start + 1),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    },
  });
}
