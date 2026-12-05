import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { parseNovelEdition } from "@/lib/editions";
import { sanitizeChapterBlocks } from "@/lib/chapterBlocks";
import { getChapterCacheTag } from "@/lib/chapterOverrides";
import { getStaffRoleForUser } from "@/lib/editorialAuth";

export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const role = await getStaffRoleForUser(supabase, user);
  if (!role) {
    return NextResponse.json({ error: "Editorial staff access required." }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const edition = parseNovelEdition(searchParams.get("edition"));
  const chapterId = Number(searchParams.get("id"));
  if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 5000) {
    return NextResponse.json({ error: "Invalid chapter ID." }, { status: 400 });
  }

  const { data: revisions, error } = await supabase
    .from("chapter_revisions")
    .select("id, edition, chapter_id, version, title, blocks, editor_username, note, created_at")
    .eq("edition", edition)
    .eq("chapter_id", chapterId)
    .order("version", { ascending: false })
    .limit(25);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ revisions: revisions || [] });
}

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const role = await getStaffRoleForUser(supabase, user);
  if (!role) {
    return NextResponse.json({ error: "Editorial staff access required." }, { status: 403 });
  }

  let body: {
    edition?: string;
    chapterId?: number;
    title?: string;
    blocks?: unknown;
    expectedVersion?: number;
    note?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const edition = parseNovelEdition(body.edition);
  const chapterId = Number(body.chapterId);
  if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 5000) {
    return NextResponse.json({ error: "Invalid chapter ID." }, { status: 400 });
  }

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 260) : "";
  if (!title) {
    return NextResponse.json({ error: "Chapter title cannot be empty." }, { status: 400 });
  }

  let sanitizedBlocks;
  try {
    sanitizedBlocks = sanitizeChapterBlocks(body.blocks);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Invalid chapter blocks.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const expectedVersion =
    typeof body.expectedVersion === "number" && Number.isInteger(body.expectedVersion)
      ? body.expectedVersion
      : 0;
  const note =
    typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 240) : null;

  const { data, error } = await supabase.rpc("save_chapter_override", {
    p_edition: edition,
    p_chapter_id: chapterId,
    p_title: title,
    p_blocks: sanitizedBlocks,
    p_expected_version: expectedVersion,
    p_note: note,
  });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const result = (data || {}) as {
    ok?: boolean;
    conflict?: boolean;
    current_version?: number;
    version?: number;
    updated_by?: string;
  };

  if (result.conflict) {
    return NextResponse.json(
      {
        error: "Another editor saved a newer version of this chapter. Reload to view latest changes.",
        conflict: true,
        currentVersion: result.current_version ?? 0,
      },
      { status: 409 }
    );
  }

  revalidateTag(getChapterCacheTag(edition, chapterId));
  revalidateTag("chapter-overrides");

  return NextResponse.json({
    ok: true,
    version: result.version ?? expectedVersion + 1,
    updatedBy: result.updated_by ?? null,
    title,
    blocks: sanitizedBlocks,
  });
}

export async function DELETE(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const role = await getStaffRoleForUser(supabase, user);
  if (role !== "admin" && role !== "moderator") {
    return NextResponse.json(
      { error: "Only admins or moderators can reset a chapter to original text." },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(request.url);
  const edition = parseNovelEdition(searchParams.get("edition"));
  const chapterId = Number(searchParams.get("id"));
  if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 5000) {
    return NextResponse.json({ error: "Invalid chapter ID." }, { status: 400 });
  }

  const { error } = await supabase
    .from("chapter_overrides")
    .delete()
    .eq("edition", edition)
    .eq("chapter_id", chapterId);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  revalidateTag(getChapterCacheTag(edition, chapterId));
  revalidateTag("chapter-overrides");

  return NextResponse.json({ ok: true });
}
