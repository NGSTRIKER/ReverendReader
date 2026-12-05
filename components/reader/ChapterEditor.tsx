"use client";

import React, { useState, useRef } from "react";
import {
  ChapterBlock,
  ChapterRevisionRecord,
  NovelEdition,
  StaffRole,
} from "@/types/novel";
import { createBlockId } from "@/lib/chapterBlocks";
import { createClient } from "@/lib/supabase/client";
import {
  Save,
  X,
  Plus,
  ArrowUp,
  ArrowDown,
  Trash2,
  Image as ImageIcon,
  Quote,
  Feather,
  AlignLeft,
  History,
  RotateCcw,
  Loader2,
  AlertCircle,
} from "lucide-react";

interface ChapterEditorProps {
  edition: NovelEdition;
  chapterId: number;
  initialTitle: string;
  initialBlocks: ChapterBlock[];
  initialVersion: number;
  staffRole: StaffRole;
  onCancel: () => void;
  onSaved: (result: { title: string; blocks: ChapterBlock[]; version: number }) => void;
  onResetToBase: () => Promise<void>;
}

function measureImageDimensions(file: File): Promise<{ width?: number; height?: number }> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      const dims = { width: img.naturalWidth || undefined, height: img.naturalHeight || undefined };
      URL.revokeObjectURL(objectUrl);
      resolve(dims);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({});
    };
    img.src = objectUrl;
  });
}

export function ChapterEditor({
  edition,
  chapterId,
  initialTitle,
  initialBlocks,
  initialVersion,
  staffRole,
  onCancel,
  onSaved,
  onResetToBase,
}: ChapterEditorProps) {
  const [title, setTitle] = useState(initialTitle);
  const [blocks, setBlocks] = useState<ChapterBlock[]>(() => initialBlocks.map((b) => ({ ...b })));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [uploadingAtIndex, setUploadingAtIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRevisions, setShowRevisions] = useState(false);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [revisions, setRevisions] = useState<ChapterRevisionRecord[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingImageInsertIndexRef = useRef<number>(0);

  const isRtl = edition === "ar";
  const canEditText = staffRole === "admin" || staffRole === "moderator" || staffRole === "translator";
  const canUploadArt = staffRole === "admin" || staffRole === "moderator" || staffRole === "artist";
  const canResetBase = staffRole === "admin" || staffRole === "moderator";

  const insertBlockAt = (index: number, block: ChapterBlock) => {
    setBlocks((prev) => {
      const next = [...prev];
      next.splice(index, 0, block);
      return next;
    });
  };

  const moveBlock = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= blocks.length) return;
    setBlocks((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeBlock = (index: number) => {
    setBlocks((prev) => prev.filter((_, i) => i !== index));
  };

  const updateBlock = (index: number, updater: (prev: ChapterBlock) => ChapterBlock) => {
    setBlocks((prev) => prev.map((b, i) => (i === index ? updater(b) : b)));
  };

  const triggerImageUpload = (insertIndex: number) => {
    pendingImageInsertIndexRef.current = insertIndex;
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setError("Illustration must be 5 MB or smaller.");
      return;
    }

    const insertIdx = pendingImageInsertIndexRef.current;
    setUploadingAtIndex(insertIdx);
    setError(null);

    try {
      const supabase = createClient();
      const dims = await measureImageDimensions(file);
      const ext = file.name.split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
      const filePath = `${edition}/${chapterId}/${createBlockId("art")}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from("chapter-art")
        .upload(filePath, file, { contentType: file.type, upsert: false });

      if (uploadError) {
        throw new Error(uploadError.message);
      }

      const { data: publicData } = supabase.storage.from("chapter-art").getPublicUrl(filePath);
      if (!publicData?.publicUrl) {
        throw new Error("Could not resolve public URL for uploaded illustration.");
      }

      insertBlockAt(insertIdx, {
        id: createBlockId("img"),
        type: "image",
        url: publicData.publicUrl,
        alt: file.name.replace(/\.[^.]+$/, ""),
        width: dims.width,
        height: dims.height,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to upload illustration.");
    } finally {
      setUploadingAtIndex(null);
    }
  };

  const handleLoadRevisions = async () => {
    const nextOpen = !showRevisions;
    setShowRevisions(nextOpen);
    if (!nextOpen) return;

    setLoadingRevisions(true);
    try {
      const res = await fetch(`/api/editor/chapter?edition=${edition}&id=${chapterId}`);
      const json = await res.json();
      if (res.ok && Array.isArray(json.revisions)) {
        setRevisions(json.revisions);
      }
    } catch {
      setError("Could not load revision history.");
    } finally {
      setLoadingRevisions(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/editor/chapter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          edition,
          chapterId,
          title,
          blocks,
          expectedVersion: initialVersion,
          note: note.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || "Failed to save chapter changes.");
        return;
      }
      onSaved({
        title: json.title,
        blocks: json.blocks,
        version: json.version,
      });
    } catch {
      setError("Network error while saving chapter.");
    } finally {
      setSaving(false);
    }
  };

  const renderInsertBar = (insertIndex: number) => (
    <div className="my-2 flex flex-wrap items-center justify-center gap-1.5 rounded-xl border border-dashed border-line bg-paper/60 px-2 py-1.5">
      {canEditText && (
        <>
          <button
            type="button"
            onClick={() =>
              insertBlockAt(insertIndex, { id: createBlockId("p"), type: "paragraph", text: "" })
            }
            className="btn-quiet rounded-lg px-2.5 py-1 text-[11px] font-medium inline-flex items-center gap-1"
          >
            <Plus className="h-3 w-3" />
            <AlignLeft className="h-3 w-3" />
            <span>Paragraph</span>
          </button>
          <button
            type="button"
            onClick={() =>
              insertBlockAt(insertIndex, { id: createBlockId("poem"), type: "poem", lines: [""] })
            }
            className="btn-quiet rounded-lg px-2.5 py-1 text-[11px] font-medium inline-flex items-center gap-1"
          >
            <Plus className="h-3 w-3" />
            <Feather className="h-3 w-3" />
            <span>Poem Box</span>
          </button>
          <button
            type="button"
            onClick={() =>
              insertBlockAt(insertIndex, { id: createBlockId("quote"), type: "quote", text: "" })
            }
            className="btn-quiet rounded-lg px-2.5 py-1 text-[11px] font-medium inline-flex items-center gap-1"
          >
            <Plus className="h-3 w-3" />
            <Quote className="h-3 w-3" />
            <span>Quote Box</span>
          </button>
        </>
      )}
      {canUploadArt && (
        <button
          type="button"
          disabled={uploadingAtIndex !== null}
          onClick={() => triggerImageUpload(insertIndex)}
          className="btn-quiet rounded-lg px-2.5 py-1 text-[11px] font-medium text-accent inline-flex items-center gap-1"
        >
          {uploadingAtIndex === insertIndex ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Plus className="h-3 w-3" />
          )}
          <ImageIcon className="h-3 w-3" />
          <span>Image</span>
        </button>
      )}
    </div>
  );

  return (
    <section
      aria-label="Chapter Editor"
      className="mx-auto my-4 sm:my-8 w-full max-w-[820px] rounded-2xl border border-accent/35 bg-surface p-4 sm:p-8 shadow-xl font-sans"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/webp,image/png,image/jpeg,image/gif"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Sticky Toolbar */}
      <div className="sticky top-14 z-20 -mx-2 mb-5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper/95 backdrop-blur-md px-3 py-2.5 shadow-sm">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-accent/15 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-accent">
            Editing ({staffRole})
          </span>
          <span className="text-xs font-mono text-muted">
            {edition.toUpperCase()} · Ch. {chapterId} · v{initialVersion}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleLoadRevisions}
            className="btn-quiet min-h-[36px] rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5"
          >
            <History className="h-3.5 w-3.5" />
            <span>History</span>
          </button>

          {canResetBase && initialVersion > 0 && (
            <button
              type="button"
              onClick={() => void onResetToBase()}
              className="btn-quiet min-h-[36px] rounded-lg px-2.5 text-xs text-danger inline-flex items-center gap-1.5"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Base</span>
            </button>
          )}

          <button
            type="button"
            onClick={onCancel}
            className="btn-quiet min-h-[36px] rounded-lg px-3 text-xs inline-flex items-center gap-1"
          >
            <X className="h-3.5 w-3.5" />
            <span>Cancel</span>
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="btn-primary min-h-[36px] rounded-lg px-4 text-xs font-semibold inline-flex items-center gap-1.5"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span>Save &amp; Publish</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="mb-4 flex items-center gap-2 rounded-xl border border-danger/40 bg-danger/10 px-4 py-2.5 text-xs text-danger"
        >
          <AlertCircle className="h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Revisions Drawer */}
      {showRevisions && (
        <div className="mb-5 rounded-xl border border-line bg-paper p-3.5 space-y-2">
          <p className="text-xs font-semibold text-ink">Saved Revisions</p>
          {loadingRevisions ? (
            <p className="text-xs text-muted">Loading revisions...</p>
          ) : revisions.length === 0 ? (
            <p className="text-xs text-muted">No saved revisions yet for this chapter.</p>
          ) : (
            <ul className="divide-y divide-line max-h-48 overflow-y-auto">
              {revisions.map((rev) => (
                <li key={rev.id} className="flex items-center justify-between gap-2 py-2 text-xs">
                  <div>
                    <span className="font-mono font-semibold text-ink">v{rev.version}</span>
                    {rev.editor_username && (
                      <span className="text-muted ml-2">by @{rev.editor_username}</span>
                    )}
                    {rev.note && <span className="text-muted ml-2">— {rev.note}</span>}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setTitle(rev.title);
                      setBlocks(rev.blocks.map((b) => ({ ...b })));
                      setShowRevisions(false);
                    }}
                    className="btn-quiet rounded-lg px-2.5 py-1 text-[11px] font-medium"
                  >
                    Load into editor
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Title & Edit Note */}
      <div className="mb-5 grid grid-cols-1 sm:grid-cols-[1fr_240px] gap-3">
        <div>
          <label className="block text-[11px] font-medium uppercase tracking-wider text-muted mb-1">
            Chapter Title
          </label>
          <input
            type="text"
            dir={isRtl ? "rtl" : "ltr"}
            value={title}
            disabled={!canEditText}
            onChange={(e) => setTitle(e.target.value)}
            className="field min-h-[42px] w-full rounded-xl px-3.5 text-sm font-serif font-semibold"
          />
        </div>
        <div>
          <label className="block text-[11px] font-medium uppercase tracking-wider text-muted mb-1">
            Edit Note (Optional)
          </label>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Fixed typo / added art"
            className="field min-h-[42px] w-full rounded-xl px-3 text-xs"
          />
        </div>
      </div>

      {/* Blocks List */}
      {renderInsertBar(0)}

      <div className="space-y-3">
        {blocks.map((block, index) => (
          <div key={block.id || index}>
            <div className="rounded-xl border border-line bg-paper p-3 sm:p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-mono uppercase tracking-wider text-accent font-semibold">
                  {block.type === "poem"
                    ? "Poem Box"
                    : block.type === "quote"
                      ? "Quote Box"
                      : block.type === "image"
                        ? "Illustration"
                        : "Paragraph"}
                </span>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={index === 0}
                    onClick={() => moveBlock(index, -1)}
                    aria-label="Move block up"
                    className="icon-btn h-7 w-7 rounded-lg"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={index === blocks.length - 1}
                    onClick={() => moveBlock(index, 1)}
                    aria-label="Move block down"
                    className="icon-btn h-7 w-7 rounded-lg"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeBlock(index)}
                    aria-label="Delete block"
                    className="icon-btn h-7 w-7 rounded-lg text-danger hover:bg-danger/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {block.type === "paragraph" && (
                <textarea
                  rows={3}
                  dir={isRtl ? "rtl" : "ltr"}
                  disabled={!canEditText}
                  value={block.text}
                  onChange={(e) =>
                    updateBlock(index, (prev) =>
                      prev.type === "paragraph" ? { ...prev, text: e.target.value } : prev
                    )
                  }
                  className="field w-full rounded-xl p-3 text-sm leading-relaxed"
                />
              )}

              {block.type === "quote" && (
                <div className="space-y-2">
                  <input
                    type="text"
                    dir={isRtl ? "rtl" : "ltr"}
                    disabled={!canEditText}
                    value={block.speaker || ""}
                    onChange={(e) =>
                      updateBlock(index, (prev) =>
                        prev.type === "quote" ? { ...prev, speaker: e.target.value } : prev
                      )
                    }
                    placeholder="Speaker / Source (optional)"
                    className="field min-h-[38px] w-full rounded-lg px-3 text-xs"
                  />
                  <textarea
                    rows={3}
                    dir={isRtl ? "rtl" : "ltr"}
                    disabled={!canEditText}
                    value={block.text}
                    onChange={(e) =>
                      updateBlock(index, (prev) =>
                        prev.type === "quote" ? { ...prev, text: e.target.value } : prev
                      )
                    }
                    placeholder="Quote text..."
                    className="field w-full rounded-xl p-3 text-sm italic"
                  />
                </div>
              )}

              {block.type === "poem" && (
                <div className="space-y-2">
                  <input
                    type="text"
                    dir={isRtl ? "rtl" : "ltr"}
                    disabled={!canEditText}
                    value={block.title || ""}
                    onChange={(e) =>
                      updateBlock(index, (prev) =>
                        prev.type === "poem" ? { ...prev, title: e.target.value } : prev
                      )
                    }
                    placeholder="Poem title (optional)"
                    className="field min-h-[38px] w-full rounded-lg px-3 text-xs"
                  />
                  <textarea
                    rows={4}
                    dir={isRtl ? "rtl" : "ltr"}
                    disabled={!canEditText}
                    value={block.lines.join("\n")}
                    onChange={(e) =>
                      updateBlock(index, (prev) =>
                        prev.type === "poem"
                          ? { ...prev, lines: e.target.value.split("\n") }
                          : prev
                      )
                    }
                    placeholder="One verse line per line..."
                    className="field w-full rounded-xl p-3 text-sm leading-relaxed"
                  />
                </div>
              )}

              {block.type === "image" && (
                <div className="space-y-2">
                  <img
                    src={block.url}
                    alt={block.alt}
                    className="max-h-60 w-auto rounded-lg border border-line object-contain bg-sunken"
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={block.alt}
                      onChange={(e) =>
                        updateBlock(index, (prev) =>
                          prev.type === "image" ? { ...prev, alt: e.target.value } : prev
                        )
                      }
                      placeholder="Alt text"
                      className="field min-h-[36px] rounded-lg px-3 text-xs"
                    />
                    <input
                      type="text"
                      dir={isRtl ? "rtl" : "ltr"}
                      value={block.caption || ""}
                      onChange={(e) =>
                        updateBlock(index, (prev) =>
                          prev.type === "image" ? { ...prev, caption: e.target.value } : prev
                        )
                      }
                      placeholder="Caption (optional)"
                      className="field min-h-[36px] rounded-lg px-3 text-xs"
                    />
                  </div>
                </div>
              )}
            </div>

            {renderInsertBar(index + 1)}
          </div>
        ))}
      </div>
    </section>
  );
}
