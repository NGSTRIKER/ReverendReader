/* Hallmark · macrostructure: reading-apparatus · theme: seal-ink · genre: editorial
 * pre-emit critique: P5 H5 E5 S5 R5 V5
 * slop test: pass
 */

"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  ManifestData,
  ReaderSettings,
  Bookmark,
  ChapterMetadata,
  NovelEdition,
  ChapterPayload,
  StaffRole,
} from "@/types/novel";
import { EDITION_ASSET_MAP, getEditionHtmlLang } from "@/lib/editions";
import { ChapterNavigation } from "./ChapterNavigation";
import { ChapterContent } from "./ChapterContent";
import { InteractionSidebar } from "./InteractionSidebar";
import { useFluidScroll } from "./useFluidScroll";
import {
  fetchChapterPayload,
  invalidateChapterCache,
  preloadChapter,
} from "@/lib/chapterFetcher";
import { blocksToPlainParagraphs, textToParagraphBlocks } from "@/lib/chapterBlocks";
import { useParadeeTts } from "@/lib/tts/useParadeeTts";
import {
  loadThemeSettings,
  saveThemeSettings,
  loadBookmarks,
  saveBookmarks,
  toggleBookmarkStorage,
  setCookie,
  loadSidebarVisibility,
  saveSidebarVisibility,
  loadGuestChapterScroll,
  saveGuestChapterScroll,
  DEFAULT_SETTINGS,
} from "@/lib/storage";
import { createClient } from "@/lib/supabase/client";
import {
  createDefaultChapterSocialState,
  fetchChapterSocial,
  setChapterLike,
  updateChapterReaction,
  setCachedChapterSocial,
  withActionLock,
  isActionLocked,
  getRandomPollIntervalMs,
  MIN_POLL_INTERVAL_MS,
  type ChapterSocialState,
  type ReactionType,
} from "@/lib/supabase/social";
import {
  syncReadingProgress,
  fetchReadingProgress,
  fetchCloudBookmarksResult,
  addCloudBookmark,
  removeCloudBookmark,
  ERROR_SAVE_FAILED,
  type ProgressPayload,
  type PendingProgressRecord,
  getProgressWriterId,
  queueProgress,
  getPendingProgress,
  listPendingProgress,
  rebasePendingProgress,
  markPendingProgressConflict,
  clearPendingProgress,
} from "@/lib/supabase/sync";
import type { User } from "@supabase/supabase-js";
import { AlertCircle, CheckCircle2, LogIn, RefreshCw, X } from "lucide-react";

// Lazy-load modals with dynamic imports to strip them from the initial JS bundle
const ChapterSelectorModal = dynamic(
  () => import("./ChapterSelectorModal").then((mod) => mod.ChapterSelectorModal),
  { ssr: false }
);

const SettingsModal = dynamic(
  () => import("./SettingsModal").then((mod) => mod.SettingsModal),
  { ssr: false }
);

const CommentsDrawer = dynamic(
  () => import("./CommentsDrawer").then((mod) => mod.CommentsDrawer),
  { ssr: false }
);

const TtsPlayerBar = dynamic(
  () => import("./TtsPlayerBar").then((mod) => mod.TtsPlayerBar),
  { ssr: false }
);

const ChapterEditor = dynamic(
  () => import("./ChapterEditor").then((mod) => mod.ChapterEditor),
  { ssr: false }
);

export interface InitialChapterInfo {
  id: number;
  number: number;
  title: string;
  wordCount: number;
}

interface ReaderInterfaceProps {
  manifest?: ManifestData;
  initialEdition?: NovelEdition;
  initialChapter?: InitialChapterInfo;
  totalChapters?: number;
  initialPayload?: ChapterPayload | null;
  initialContent?: string | null;
  initialChapterId?: number;
  initialSettings?: ReaderSettings;
  initialScroll?: number;
  initialVersion?: number;
  initialUserId?: string;
  initialStaffRole?: StaffRole | null;
  initialTocOpen?: boolean;
}

interface ToastNotice {
  id: string;
  type: "error" | "success" | "info";
  message: string;
  actions?: Array<{ label: string; onClick: () => void }>;
  action?: {
    label: string;
    href?: string;
    onClick?: () => void;
  };
}

export function ReaderInterface({
  manifest,
  initialEdition = "en",
  initialChapter,
  totalChapters,
  initialPayload,
  initialContent,
  initialChapterId = 1,
  initialSettings = DEFAULT_SETTINGS,
  initialScroll,
  initialVersion,
  initialUserId,
  initialStaffRole = null,
  initialTocOpen = false,
}: ReaderInterfaceProps) {
  const totalChaptersCount = totalChapters ?? manifest?.totalChapters ?? 2334;
  const initialId = initialChapter?.id ?? initialChapterId ?? 1;

  // Language & Edition State (English translation, Chinese raw, or Arabic Volume 3)
  const [edition, setEdition] = useState<NovelEdition>(initialEdition);
  const manifestsRef = useRef<Record<NovelEdition, ChapterMetadata[] | null>>({
    en: manifest && (!manifest.edition || manifest.edition === "en") ? manifest.chapters : null,
    zh: manifest && manifest.edition === "zh" ? manifest.chapters : null,
    ar: manifest && manifest.edition === "ar" ? manifest.chapters : null,
  });

  // Ensure the chosen edition is persisted to localStorage, cookie, and <html lang>
  useEffect(() => {
    try {
      localStorage.setItem("reverend_reader_edition", edition);
      setCookie("reverend_reader_edition", edition);
      document.documentElement.lang = getEditionHtmlLang(edition);
    } catch {}
  }, [edition]);

  // Current Chapter State
  const [currentChapterId, setCurrentChapterId] = useState<number>(initialId);
  const [payload, setPayload] = useState<ChapterPayload | null>(() => {
    if (initialPayload) return initialPayload;
    if (initialContent) {
      return {
        title: initialChapter?.title ?? `Chapter ${initialId}`,
        blocks: textToParagraphBlocks(initialContent),
        source: "base",
        version: 0,
      };
    }
    return null;
  });
  const [loading, setLoading] = useState<boolean>(!initialPayload && !initialContent);
  const [error, setError] = useState<string | null>(null);
  const [staffRole] = useState<StaffRole | null>(initialStaffRole);
  const [isEditing, setIsEditing] = useState<boolean>(false);

  // User Auth State
  const [user, setUser] = useState<User | null>(null);
  const userRef = useRef<User | null>(null);

  // Lazy-loaded chapters manifest (avoids embedding 520KB in SSR HTML)
  const [chapters, setChapters] = useState<ChapterMetadata[]>(() => manifest?.chapters || []);
  const [isManifestLoading, setIsManifestLoading] = useState<boolean>(
    () => !(manifest?.chapters && manifest.chapters.length > 0)
  );

  // Modals State
  const [isTocOpen, setIsTocOpen] = useState(initialTocOpen);
  const [tocInitialTab, setTocInitialTab] = useState<"chapters" | "bookmarks">("chapters");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCommentsOpen, setIsCommentsOpen] = useState(false);

  // Interaction Sidebar Visibility & Chapter Social State
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(true);
  const [socialState, setSocialState] = useState<ChapterSocialState>(() =>
    createDefaultChapterSocialState(initialId)
  );

  // Toast / Feedback State
  const [toastNotice, setToastNotice] = useState<ToastNotice | null>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Preferences & Bookmarks State (initialized from SSR props to prevent hydration mismatch)
  const [settings, setSettings] = useState<ReaderSettings>(initialSettings);
  const settingsSaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const pendingSettingsRef = useRef<ReaderSettings | null>(null);

  // Desktop fluid momentum scrolling hook
  useFluidScroll(settings.scrollFluidity ?? 0);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [bookmarkError, setBookmarkError] = useState<string | null>(null);
  const guestImportOfferedForRef = useRef<string | null>(null);
  const [customBgUrl, setCustomBgUrl] = useState<string | null>(null);
  const prevCustomBgRef = useRef<string | null>(null);

  // Progress sync tracking refs
  const currentVersionRef = useRef<number | null>(initialUserId ? initialVersion ?? null : null);
  const versionOwnerRef = useRef<string | null>(initialUserId ?? null);
  const progressWriterIdRef = useRef(getProgressWriterId());
  const progressSessionIdRef = useRef<string>(
    `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  );
  const progressPipelineRef = useRef<Promise<void>>(Promise.resolve());
  const lastAcceptedSequenceRef = useRef(new Map<string, number>());
  const scrollDebounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const guestScrollDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const lastSavedScrollRef = useRef<number>(-1);
  const targetRestorationScrollRef = useRef<number | undefined>(initialScroll);

  const showToast = useCallback((notice: Omit<ToastNotice, "id">) => {
    const id = String(Date.now());
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);

    setToastNotice({ ...notice, id });

    // Only auto-dismiss non-error notices without interactive action arrays
    if (notice.type !== "error" && !notice.actions?.length) {
      toastTimeoutRef.current = setTimeout(() => {
        setToastNotice(null);
      }, 4500);
    }
  }, []);

  const loadUserBookmarks = useCallback(
    async (activeUserId: string) => {
      try {
        const supabase = createClient();
        const res = await fetchCloudBookmarksResult(supabase, activeUserId);
        if (userRef.current?.id !== activeUserId) return;

        if (!res.success) {
          setBookmarkError("Couldn't load your cloud bookmarks right now.");
          return;
        }

        setBookmarkError(null);
        setBookmarks(res.bookmarks);

        // Offer a one-click import if the signed-in reader also saved local guest bookmarks
        if (guestImportOfferedForRef.current !== activeUserId) {
          guestImportOfferedForRef.current = activeUserId;
          const guestBookmarks = loadBookmarks();
          const cloudIds = new Set(res.bookmarks.map((b) => b.chapterId));
          const missing = guestBookmarks.filter((b) => !cloudIds.has(b.chapterId));

          if (missing.length > 0) {
            showToast({
              type: "info",
              message: `Found ${missing.length} bookmark${missing.length === 1 ? "" : "s"} saved on this device.`,
              actions: [
                {
                  label: "Import to account",
                  onClick: () => {
                    setToastNotice(null);
                    void (async () => {
                      const sb = createClient();
                      const imported: Bookmark[] = [];
                      for (const item of missing) {
                        const addRes = await addCloudBookmark(sb, activeUserId, item);
                        if (addRes.success) {
                          imported.push(item);
                        }
                      }
                      if (userRef.current?.id === activeUserId && imported.length > 0) {
                        setBookmarks((prev) => {
                          const existing = new Set(prev.map((b) => b.chapterId));
                          return [
                            ...imported.filter((b) => !existing.has(b.chapterId)),
                            ...prev,
                          ];
                        });
                        const importedIds = new Set(imported.map((b) => b.chapterId));
                        saveBookmarks(guestBookmarks.filter((b) => !importedIds.has(b.chapterId)));
                        showToast({
                          type: "success",
                          message: `Imported ${imported.length} bookmark${imported.length === 1 ? "" : "s"} to your account.`,
                        });
                      } else if (imported.length === 0) {
                        showToast({
                          type: "error",
                          message: "Couldn't import local bookmarks right now.",
                        });
                      }
                    })();
                  },
                },
                {
                  label: "Not now",
                  onClick: () => setToastNotice(null),
                },
              ],
            });
          }
        }
      } catch {
        if (userRef.current?.id === activeUserId) {
          setBookmarkError("Couldn't load your cloud bookmarks right now.");
        }
      }
    },
    [showToast]
  );

  // Check auth and load account-scoped cloud data.
  useEffect(() => {
    let supabase: ReturnType<typeof createClient>;
    try {
      supabase = createClient();
    } catch {
      setBookmarks(loadBookmarks());
      return;
    }
    let disposed = false;
    let authEventReceived = false;

    const applyUser = (activeUser: User | null) => {
      userRef.current = activeUser;
      setUser(activeUser);

      if (!activeUser) {
        currentVersionRef.current = null;
        versionOwnerRef.current = null;
        setBookmarkError(null);
        setBookmarks(loadBookmarks());
        return;
      }

      if (versionOwnerRef.current !== activeUser.id) {
        currentVersionRef.current = null;
        versionOwnerRef.current = null;
      }
      setBookmarkError(null);
      setBookmarks([]);

      void loadUserBookmarks(activeUser.id);

      fetchReadingProgress(supabase, activeUser.id).then((snapshot) => {
        if (!disposed && userRef.current?.id === activeUser.id && snapshot.success) {
          currentVersionRef.current = snapshot.progress?.version ?? 0;
          versionOwnerRef.current = activeUser.id;
        }
      });
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      authEventReceived = true;
      applyUser(session?.user ?? null);
    });

    supabase.auth.getUser().then(({ data: { user: fetchedUser } }) => {
      if (!disposed && !authEventReceived) applyUser(fetchedUser);
    }).catch(() => {
      if (!disposed && !authEventReceived) applyUser(null);
    });

    return () => {
      disposed = true;
      subscription.unsubscribe();
    };
  }, [loadUserBookmarks]);

  // Load saved preferences, sidebar visibility, and guest chapter scroll ratio on mount
  useEffect(() => {
    try {
      const stored = loadThemeSettings();
      setSettings(stored);
      setSidebarVisible(loadSidebarVisibility());

      if (!initialUserId && initialScroll === undefined) {
        const guestScroll = loadGuestChapterScroll(initialId);
        if (typeof guestScroll === "number" && guestScroll > 0.02) {
          targetRestorationScrollRef.current = guestScroll;
        }
      }
    } catch {
      // Ignore local storage / cookie read errors
    }
  }, [initialId, initialUserId, initialScroll]);

  // Asynchronously fetch chapters manifest in the background (prevents 488KB SSR HTML payload)
  useEffect(() => {
    const applyLoadedChapters = (loaded: ChapterMetadata[]) => {
      setChapters(loaded);
      setIsManifestLoading(false);
      // If active chapter does not exist in this edition (e.g., Ch. 1-405 in Arabic Vol. 3), snap to first available chapter
      if (loaded.length > 0 && !loaded.some((c) => c.id === currentChapterId)) {
        targetRestorationScrollRef.current = undefined;
        setCurrentChapterId(loaded[0].id);
      }
    };

    const cached = manifestsRef.current[edition];
    if (cached && cached.length > 0) {
      applyLoadedChapters(cached);
      return;
    }
    let isMounted = true;
    setIsManifestLoading(true);
    const manifestUrl = EDITION_ASSET_MAP[edition].manifestUrl;
    fetch(manifestUrl, { cache: "force-cache" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ManifestData | null) => {
        if (isMounted && data?.chapters) {
          manifestsRef.current[edition] = data.chapters;
          applyLoadedChapters(data.chapters);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (isMounted) setIsManifestLoading(false);
      });
    return () => {
      isMounted = false;
    };
  }, [edition, currentChapterId]);

  // Clean up object URLs when custom background changes or unmounts
  const handleSetCustomBg = useCallback((newUrl: string | null) => {
    const safeUrl =
      typeof newUrl === "string" && /^blob:[^\s"'()\\<>]+$/i.test(newUrl) ? newUrl : null;
    if (prevCustomBgRef.current && prevCustomBgRef.current.startsWith("blob:")) {
      URL.revokeObjectURL(prevCustomBgRef.current);
    }
    prevCustomBgRef.current = safeUrl;
    setCustomBgUrl(safeUrl);
  }, []);

  useEffect(() => {
    return () => {
      if (prevCustomBgRef.current && prevCustomBgRef.current.startsWith("blob:")) {
        URL.revokeObjectURL(prevCustomBgRef.current);
      }
      if (settingsSaveTimerRef.current) {
        clearTimeout(settingsSaveTimerRef.current);
      }
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
      }
      if (guestScrollDebounceRef.current) {
        clearTimeout(guestScrollDebounceRef.current);
      }
      if (pendingSettingsRef.current) {
        saveThemeSettings(pendingSettingsRef.current);
        pendingSettingsRef.current = null;
      }
    };
  }, []);

  // Update Settings immediately in React state and debounce storage/cookie writes
  const handleUpdateSettings = useCallback((newPartial: Partial<ReaderSettings>) => {
    setSettings((prev) => {
      const updated = { ...prev, ...newPartial };
      pendingSettingsRef.current = updated;
      if (settingsSaveTimerRef.current) {
        clearTimeout(settingsSaveTimerRef.current);
      }
      settingsSaveTimerRef.current = setTimeout(() => {
        if (pendingSettingsRef.current) {
          saveThemeSettings(pendingSettingsRef.current);
          pendingSettingsRef.current = null;
        }
      }, 120);
      return updated;
    });
  }, []);

  const currentChapter: ChapterMetadata = React.useMemo(
    () =>
      chapters.find((c) => c.id === currentChapterId) ||
      (initialChapter && currentChapterId === initialChapter.id
        ? {
            id: initialChapter.id,
            number: initialChapter.number,
            title: initialChapter.title,
            wordCount: initialChapter.wordCount,
            startByte: 0,
            endByte: 0,
            length: 0,
          }
        : {
            id: currentChapterId,
            number: currentChapterId,
            title: `Chapter ${currentChapterId}`,
            startByte: 0,
            endByte: 0,
            length: 0,
            wordCount: 0,
          }),
    [chapters, currentChapterId, initialChapter]
  );

  const currentChapterIndex = React.useMemo(
    () => chapters.findIndex((c) => c.id === currentChapterId),
    [chapters, currentChapterId]
  );

  const prevChapterId = React.useMemo(() => {
    if (currentChapterIndex > 0) return chapters[currentChapterIndex - 1].id;
    if (chapters.length > 0 && currentChapterIndex === 0) return null;
    return currentChapterId > 1 ? currentChapterId - 1 : null;
  }, [chapters, currentChapterIndex, currentChapterId]);

  const nextChapterId = React.useMemo(() => {
    if (currentChapterIndex >= 0 && currentChapterIndex < chapters.length - 1) {
      return chapters[currentChapterIndex + 1].id;
    }
    if (chapters.length > 0 && currentChapterIndex === chapters.length - 1) return null;
    return currentChapterId < totalChaptersCount ? currentChapterId + 1 : null;
  }, [chapters, currentChapterIndex, currentChapterId, totalChaptersCount]);

  const hasPrev = prevChapterId !== null;
  const hasNext = nextChapterId !== null;

  const isCurrentBookmarked = bookmarks.some((b) => b.chapterId === currentChapterId);

  const showProgressConflict = useCallback(
    (
      pending: PendingProgressRecord,
      authoritative: PendingProgressRecord["authoritative"]
    ) => {
      const activeUser = userRef.current;
      if (!activeUser || activeUser.id !== pending.userId) return;

      showToast({
        type: "error",
        message: "Progress changed on another device. Your position is saved on this device.",
        actions: [
          {
            label: "Keep this device's position",
            onClick: () => {
              const nextVersion = authoritative?.record_exists ? authoritative.version : 0;
              const rebased = rebasePendingProgress(
                pending.userId,
                pending.writerId,
                pending.id,
                nextVersion
              );
              if (rebased) window.dispatchEvent(new Event("online"));
              setToastNotice(null);
            },
          },
          {
            label: "Use cloud progress",
            onClick: () => {
              clearPendingProgress(pending.userId, pending.writerId, pending.id);
              if (authoritative?.record_exists && authoritative.chapter_number) {
                currentVersionRef.current = authoritative.version;
                versionOwnerRef.current = pending.userId;
                targetRestorationScrollRef.current = authoritative.scroll_position ?? 0;
                setCurrentChapterId(authoritative.chapter_number);
                if (authoritative.chapter_number === currentChapterId) {
                  window.setTimeout(() => {
                    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
                    window.scrollTo({
                      top: (authoritative.scroll_position ?? 0) * Math.max(0, maxScroll),
                      behavior: "instant",
                    });
                  }, 100);
                }
              } else {
                currentVersionRef.current = 0;
                versionOwnerRef.current = pending.userId;
              }
              setToastNotice(null);
            },
          },
        ],
      });
    },
    [currentChapterId, showToast]
  );

  const dispatchProgressSave = useCallback(
    (payload: ProgressPayload, existingRecord?: PendingProgressRecord): Promise<void> => {
      const activeUser = userRef.current;
      if (!activeUser) return Promise.resolve();
      const isNewAction = !existingRecord;

      const currentVersion =
        versionOwnerRef.current === activeUser.id ? currentVersionRef.current : null;
      const preparedPayload = existingRecord
        ? payload
        : { ...payload, expected_version: payload.expected_version ?? currentVersion };
      const record =
        existingRecord ||
        queueProgress(
          activeUser.id,
          progressWriterIdRef.current,
          progressSessionIdRef.current,
          preparedPayload
        );

      if (!record) {
        showToast({ type: "error", message: ERROR_SAVE_FAILED });
        return Promise.resolve();
      }

      const syncOne = async () => {
        if (userRef.current?.id !== record.userId) return;

        const currentRecord = getPendingProgress(record.userId, record.writerId);
        if (currentRecord && currentRecord.id !== record.id) return;
        if (record.status === "conflict") {
          showProgressConflict(record, record.authoritative ?? null);
          return;
        }

        let requestRecord = currentRecord ?? record;
        if (requestRecord.payload.expected_version === null) {
          const supabase = createClient();
          const snapshot = await fetchReadingProgress(supabase, requestRecord.userId);
          if (!snapshot.success) {
            showToast({
              type: "error",
              message: ERROR_SAVE_FAILED,
              action: {
                label: "Retry",
                onClick: () => window.dispatchEvent(new Event("online")),
              },
            });
            return;
          }

          const authoritative = snapshot.progress
            ? {
                id: snapshot.progress.id,
                user_id: snapshot.progress.user_id,
                chapter_id: snapshot.progress.chapter_id,
                chapter_number: snapshot.progress.chapter_number,
                chapter_title: snapshot.progress.chapter_title,
                scroll_position: snapshot.progress.scroll_position,
                progress_updated_at: snapshot.progress.progress_updated_at,
                version: snapshot.progress.version,
                updated: false,
                record_exists: true,
              }
            : null;

          if (userRef.current?.id === requestRecord.userId) {
            currentVersionRef.current = snapshot.progress?.version ?? 0;
            versionOwnerRef.current = requestRecord.userId;
          }

          if (isNewAction && requestRecord.sessionId === progressSessionIdRef.current) {
            const rebased = rebasePendingProgress(
              requestRecord.userId,
              requestRecord.writerId,
              requestRecord.id,
              snapshot.progress?.version ?? 0
            );
            if (!rebased) return;
            requestRecord = rebased;
          } else {
            // An old offline record has no known baseline. Preserve it until the
            // user chooses whether to keep it or restore the current cloud state.
            const conflictRecord = markPendingProgressConflict(
              requestRecord.userId,
              requestRecord.writerId,
              requestRecord.id,
              authoritative
            );
            if (conflictRecord) showProgressConflict(conflictRecord, authoritative);
            return;
          }
        }

        if (
          requestRecord.sessionId === progressSessionIdRef.current &&
          versionOwnerRef.current === requestRecord.userId &&
          currentVersionRef.current !== null
        ) {
          const lastAccepted = lastAcceptedSequenceRef.current.get(requestRecord.writerId) ?? 0;
          if (
            requestRecord.sequence > lastAccepted &&
            requestRecord.payload.expected_version !== currentVersionRef.current
          ) {
            requestRecord =
              rebasePendingProgress(
                requestRecord.userId,
                requestRecord.writerId,
                requestRecord.id,
                currentVersionRef.current
              ) ?? requestRecord;
          }
        }

        const supabase = createClient();
        const result = await syncReadingProgress(supabase, requestRecord.userId, requestRecord.payload);
        if (!result.success || !result.authoritativeRecord) {
          if (userRef.current?.id === requestRecord.userId) {
            showToast({
              type: "error",
              message: ERROR_SAVE_FAILED,
              action: {
                label: "Retry",
                onClick: () => window.dispatchEvent(new Event("online")),
              },
            });
          }
          return;
        }

        const authoritative = result.authoritativeRecord;
        if (userRef.current?.id === requestRecord.userId) {
          currentVersionRef.current = authoritative.version;
          versionOwnerRef.current = requestRecord.userId;
        }

        if (result.updated) {
          clearPendingProgress(requestRecord.userId, requestRecord.writerId, requestRecord.id);
          lastAcceptedSequenceRef.current.set(requestRecord.writerId, requestRecord.sequence);
          if (userRef.current?.id === requestRecord.userId) {
            lastSavedScrollRef.current = requestRecord.payload.scroll_position;
          }
          return;
        }

        const alreadyCommitted =
          authoritative.record_exists &&
          authoritative.chapter_id === requestRecord.payload.chapter_id &&
          authoritative.chapter_number === requestRecord.payload.chapter_number &&
          authoritative.chapter_title === requestRecord.payload.chapter_title &&
          authoritative.scroll_position === requestRecord.payload.scroll_position;

        if (alreadyCommitted) {
          clearPendingProgress(requestRecord.userId, requestRecord.writerId, requestRecord.id);
          lastAcceptedSequenceRef.current.set(requestRecord.writerId, requestRecord.sequence);
          return;
        }

        const conflictRecord = markPendingProgressConflict(
          requestRecord.userId,
          requestRecord.writerId,
          requestRecord.id,
          authoritative
        );
        if (conflictRecord) showProgressConflict(conflictRecord, authoritative);
      };

      const scheduled = progressPipelineRef.current.then(syncOne, syncOne);
      progressPipelineRef.current = scheduled.then(() => undefined, () => undefined);
      return scheduled;
    },
    [showProgressConflict, showToast]
  );

  const drainPendingProgress = useCallback(
    (userId: string) => {
      const records = listPendingProgress(userId);
      for (const record of records) {
        if (record.status === "conflict") {
          showProgressConflict(record, record.authoritative ?? null);
        } else {
          void dispatchProgressSave(record.payload, record);
        }
      }
    },
    [dispatchProgressSave, showProgressConflict]
  );

  // Flush any pending progress immediately (on unload, visibility change, chapter switch)
  const flushProgressNow = useCallback(() => {
    if (!currentChapter) return;
    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
    const currentScrollPos =
      maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;

    const payload: ProgressPayload = {
      chapter_id: String(currentChapter.id),
      chapter_number: currentChapter.number,
      chapter_title: currentChapter.title,
      scroll_position: currentScrollPos,
      expected_version:
        versionOwnerRef.current === userRef.current?.id ? currentVersionRef.current : null,
    };

    dispatchProgressSave(payload);
  }, [currentChapter, dispatchProgressSave]);

  // Retry only this authenticated user's queues when connectivity returns.
  useEffect(() => {
    const handleOnline = () => {
      const activeUser = userRef.current;
      if (activeUser) drainPendingProgress(activeUser.id);
    };

    const handleStorage = (event: StorageEvent) => {
      const activeUser = userRef.current;
      if (
        activeUser &&
        event.key?.startsWith(`reverend_pending_progress_v2_${encodeURIComponent(activeUser.id)}_`)
      ) {
        drainPendingProgress(activeUser.id);
      }
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("storage", handleStorage);
    };
  }, [drainPendingProgress]);

  // Recover durable records after login or refresh, scoped by authenticated user.
  useEffect(() => {
    if (user) drainPendingProgress(user.id);
  }, [user?.id, drainPendingProgress]);

  // Visibility change listener: save progress when leaving tab
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === "hidden" && userRef.current) {
        flushProgressNow();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [flushProgressNow]);

  // Reset scroll tracking refs whenever active chapter changes
  useEffect(() => {
    lastSavedScrollRef.current = -1;
    if (scrollDebounceTimerRef.current) {
      clearTimeout(scrollDebounceTimerRef.current);
      scrollDebounceTimerRef.current = null;
    }
    if (guestScrollDebounceRef.current) {
      clearTimeout(guestScrollDebounceRef.current);
      guestScrollDebounceRef.current = null;
    }
  }, [currentChapterId]);

  // Scroll listener: debounced progress sync (signed-in cloud + guest localStorage)
  useEffect(() => {
    const handleScroll = () => {
      if (!currentChapter) return;

      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      const normalized =
        maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;

      if (!userRef.current) {
        if (guestScrollDebounceRef.current) {
          clearTimeout(guestScrollDebounceRef.current);
        }
        guestScrollDebounceRef.current = setTimeout(() => {
          saveGuestChapterScroll(currentChapter.id, normalized);
        }, 600);
        return;
      }

      if (scrollDebounceTimerRef.current) {
        clearTimeout(scrollDebounceTimerRef.current);
      }

      scrollDebounceTimerRef.current = setTimeout(() => {
        const latestMaxScroll = document.documentElement.scrollHeight - window.innerHeight;
        const latestNormalized =
          latestMaxScroll > 0
            ? Math.min(1, Math.max(0, window.scrollY / latestMaxScroll))
            : 0;

        // Only save if scroll changed by at least 1%
        if (Math.abs(latestNormalized - lastSavedScrollRef.current) >= 0.01) {
          const payload: ProgressPayload = {
            chapter_id: String(currentChapter.id),
            chapter_number: currentChapter.number,
            chapter_title: currentChapter.title,
            scroll_position: latestNormalized,
            expected_version:
              versionOwnerRef.current === userRef.current?.id ? currentVersionRef.current : null,
          };
          dispatchProgressSave(payload);
        }
      }, 1500);
    };

    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", handleScroll);
      if (scrollDebounceTimerRef.current) {
        clearTimeout(scrollDebounceTimerRef.current);
      }
      if (guestScrollDebounceRef.current) {
        clearTimeout(guestScrollDebounceRef.current);
      }
    };
  }, [currentChapter, dispatchProgressSave]);

  // Toggle Bookmark with optimistic UI, cloud sync, and rollback
  const handleToggleBookmark = useCallback(async () => {
    if (!currentChapter) return;

    const previousBookmarks = [...bookmarks];
    const willBookmark = !isCurrentBookmarked;

    const targetBookmark: Bookmark = {
      chapterId: currentChapter.id,
      chapterNumber: currentChapter.number,
      chapterTitle: currentChapter.title,
      createdAt: new Date().toISOString(),
    };

    // 1. If not logged in, save locally and offer login
    if (!user) {
      const { bookmarks: updated } = toggleBookmarkStorage(targetBookmark);
      setBookmarks(updated);

      const returnUrl = `/read?c=${currentChapter.id}`;
      showToast({
        type: "info",
        message: willBookmark
          ? "Bookmark saved locally. Sign in with Discord to sync bookmarks across all devices."
          : "Bookmark removed locally.",
        action: willBookmark
          ? {
              label: "Sign In",
              href: `/login?next=${encodeURIComponent(returnUrl)}`,
            }
          : undefined,
      });
      return;
    }

    // 2. Optimistic update
    let updatedBookmarks: Bookmark[];
    if (willBookmark) {
      updatedBookmarks = [targetBookmark, ...previousBookmarks];
    } else {
      updatedBookmarks = previousBookmarks.filter((b) => b.chapterId !== currentChapter.id);
    }
    setBookmarks(updatedBookmarks);

    // 3. Cloud update
    const supabase = createClient();
    let res: { success: boolean; error?: string };

    if (willBookmark) {
      res = await addCloudBookmark(supabase, user.id, targetBookmark);
    } else {
      res = await removeCloudBookmark(supabase, user.id, currentChapter.id);
    }

    if (!res.success) {
      // Rollback optimistic update
      if (userRef.current?.id === user.id) setBookmarks(previousBookmarks);
      showToast({
        type: "error",
        message: ERROR_SAVE_FAILED,
        action: {
          label: "Retry",
          onClick: () => handleToggleBookmark(),
        },
      });
    } else {
      if (userRef.current?.id !== user.id) return;
      showToast({
        type: "success",
        message: willBookmark ? "Bookmark saved to your cloud library." : "Bookmark removed.",
      });
    }
  }, [currentChapter, isCurrentBookmarked, bookmarks, user, showToast]);

  // Remove a specific bookmark (from modal or list) with optimistic rollback
  const handleRemoveBookmark = useCallback(
    async (chapterId: number) => {
      const previousBookmarks = [...bookmarks];
      const updated = previousBookmarks.filter((b) => b.chapterId !== chapterId);
      setBookmarks(updated);

      if (!user) {
        // The guest cache is not used to stage signed-in account bookmarks.
        const stored = loadBookmarks().filter((b) => b.chapterId !== chapterId);
        saveBookmarks(stored);
        showToast({
          type: "info",
          message: "Bookmark removed.",
        });
        return;
      }

      const supabase = createClient();
      const res = await removeCloudBookmark(supabase, user.id, chapterId);

      if (!res.success) {
        if (userRef.current?.id === user.id) setBookmarks(previousBookmarks);
        showToast({
          type: "error",
          message: ERROR_SAVE_FAILED,
        });
      } else {
        if (userRef.current?.id !== user.id) return;
        showToast({
          type: "success",
          message: "Bookmark removed.",
        });
      }
    },
    [bookmarks, user, showToast]
  );

  // Restore scroll position after content renders and fonts finish laying out
  useEffect(() => {
    if (loading || !payload) return;

    if (targetRestorationScrollRef.current !== undefined) {
      const scrollRatio = targetRestorationScrollRef.current;
      targetRestorationScrollRef.current = undefined;

      let cancelled = false;
      const applyScroll = () => {
        if (cancelled) return;
        requestAnimationFrame(() => {
          if (cancelled) return;
          const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
          if (maxScroll > 0) {
            window.scrollTo({
              top: scrollRatio * maxScroll,
              behavior: "instant",
            });
          }
        });
      };

      const fontsReady =
        typeof document !== "undefined" && "fonts" in document ? document.fonts.ready : Promise.resolve();
      void Promise.race([
        fontsReady,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]).then(applyScroll);

      return () => {
        cancelled = true;
      };
    }
  }, [loading, payload]);

  // Load Chapter Content
  const loadChapter = useCallback(
    async (id: number) => {
      const edChapters = manifestsRef.current[edition];
      if (edChapters && edChapters.length > 0 && !edChapters.some((c) => c.id === id)) {
        // Wait for chapter snap instead of firing a 404 fetch when switching editions
        return;
      }

      setLoading(true);
      setError(null);

    try {
      const nextPayload = await fetchChapterPayload({ id }, edition);
      setPayload(nextPayload);
      setIsEditing(false);
      setLoading(false);

        // Save last read position to cookie and localStorage
        try {
          localStorage.setItem("reverend_last_read", String(id));
          setCookie("reverend_last_read", String(id));
        } catch {}

        // Update URL query parameter without triggering full reload
        const url = new URL(window.location.href);
        url.searchParams.set("c", String(id));
        url.searchParams.set("edition", edition);
        url.searchParams.delete("scroll");
        url.searchParams.delete("toc");
        window.history.replaceState({}, "", url.toString());

        // If not restoring scroll, jump cleanly to chapter top
        if (targetRestorationScrollRef.current === undefined) {
          window.scrollTo({ top: 0, behavior: "instant" });
        }

        // Preload adjacent chapters in background
        if (nextChapterId !== null) {
          preloadChapter({ id: nextChapterId }, edition);
        }
        if (prevChapterId !== null) {
          preloadChapter({ id: prevChapterId }, edition);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Couldn't load this chapter right now.";
        setError(message);
        setLoading(false);
      }
    },
    [edition, prevChapterId, nextChapterId]
  );

  const isInitialMount = useRef(true);
  const hasInitialSSR = Boolean(initialPayload || initialContent);

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      if (hasInitialSSR && currentChapterId === initialId) {
        // Content was pre-rendered by SSR; preload adjacent chapters
        if (nextChapterId !== null) {
          preloadChapter({ id: nextChapterId }, edition);
        }
        if (prevChapterId !== null) {
          preloadChapter({ id: prevChapterId }, edition);
        }
        return;
      }
    }
    loadChapter(currentChapterId);
  }, [currentChapterId, loadChapter, hasInitialSSR, initialId, prevChapterId, nextChapterId, edition]);

  const handlePrev = useCallback(() => {
    if (prevChapterId !== null) {
      flushProgressNow();
      setCurrentChapterId(prevChapterId);
    }
  }, [prevChapterId, flushProgressNow]);

  const handleNext = useCallback(() => {
    if (nextChapterId !== null) {
      flushProgressNow();
      setCurrentChapterId(nextChapterId);
    }
  }, [nextChapterId, flushProgressNow]);

  const chapterParagraphs = React.useMemo(() => {
    if (!payload?.blocks) return [];
    return blocksToPlainParagraphs(payload.blocks);
  }, [payload]);

  const ttsEnabled = edition === "en";
  const tts = useParadeeTts({
    chapterId: currentChapterId,
    paragraphs: chapterParagraphs,
    enabled: ttsEnabled,
    onChapterEnded: hasNext ? handleNext : undefined,
  });

  const handleToggleTts = useCallback(() => {
    if (tts.isOpen) tts.closePlayer();
    else tts.openPlayer();
  }, [tts]);

  const handleRetryChapter = useCallback(() => {
    loadChapter(currentChapterId);
  }, [loadChapter, currentChapterId]);

  const handleSelectChapterFromModal = useCallback(
    (id: number) => {
      flushProgressNow();
      setCurrentChapterId(id);
    },
    [flushProgressNow]
  );

  const handleChangeEdition = useCallback(
    (nextEdition: NovelEdition) => {
      if (nextEdition === edition) return;
      flushProgressNow();

      const nextCached = manifestsRef.current[nextEdition];
      const isMissingInCached = Boolean(
        nextCached && nextCached.length > 0 && !nextCached.some((c) => c.id === currentChapterId)
      );

      if (isMissingInCached && nextCached) {
        const fallback = nextCached[0]?.id ?? 1;
        targetRestorationScrollRef.current = undefined;
        setEdition(nextEdition);
        setCurrentChapterId(fallback);
        if (nextEdition === "ar") {
          showToast({
            type: "success",
            message: `Chapter ${currentChapterId} is not yet in the Arabic edition. Showing Chapter ${fallback}.`,
          });
        }
        return;
      }

      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      if (maxScroll > 0) {
        const currentRatio = Math.min(1, Math.max(0, window.scrollY / maxScroll));
        if (currentRatio > 0.02) {
          targetRestorationScrollRef.current = currentRatio;
        }
      }
      setEdition(nextEdition);
    },
    [edition, currentChapterId, flushProgressNow, showToast]
  );

  const handleOpenToc = useCallback(() => {
    setTocInitialTab("chapters");
    setIsTocOpen(true);
  }, []);

  const handleOpenBookmarks = useCallback(() => {
    setTocInitialTab("bookmarks");
    setIsTocOpen(true);
  }, []);

  const handleCloseToc = useCallback(() => setIsTocOpen(false), []);
  const handleOpenSettings = useCallback(() => setIsSettingsOpen(true), []);
  const handleCloseSettings = useCallback(() => setIsSettingsOpen(false), []);
  const handleOpenComments = useCallback(() => setIsCommentsOpen(true), []);
  const handleCloseComments = useCallback(() => setIsCommentsOpen(false), []);

  // Toggle sidebar visibility and persist to localStorage
  const handleToggleSidebarVisible = useCallback((nextVisible: boolean) => {
    setSidebarVisible(nextVisible);
    saveSidebarVisibility(nextVisible);
  }, []);

  // Fetch and actively poll interactions for the active chapter (randomized 10s-40s per client)
  useEffect(() => {
    let cancelled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let lastFetchedAt = 0;

    setSocialState((prev) =>
      prev.chapterId === String(currentChapterId)
        ? prev
        : createDefaultChapterSocialState(currentChapterId)
    );

    const performFetch = async (bypassCache = false) => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const chapterKey = String(currentChapterId);
      if (
        isActionLocked(`chapter-like:${chapterKey}`) ||
        isActionLocked(`chapter-reaction:${chapterKey}`)
      ) {
        return;
      }

      try {
        const supabase = createClient();
        const res = await fetchChapterSocial(supabase, currentChapterId, {
          viewerId: user?.id ?? null,
          bypassCache,
        });
        if (!cancelled && res.success) {
          lastFetchedAt = Date.now();
          setSocialState(res.state);
        }
      } catch {
        // Public reading works even when Supabase is not configured locally
      }
    };

    const scheduleNextPoll = () => {
      if (cancelled) return;
      const interval = getRandomPollIntervalMs();
      pollTimer = setTimeout(async () => {
        await performFetch(true);
        scheduleNextPoll();
      }, interval);
    };

    // Immediate initial fetch
    void performFetch(false).then(() => {
      scheduleNextPoll();
    });

    // Re-check when window returns to focus if at least 10s has passed
    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - lastFetchedAt >= MIN_POLL_INTERVAL_MS
      ) {
        if (pollTimer) clearTimeout(pollTimer);
        void performFetch(true).then(() => {
          scheduleNextPoll();
        });
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [currentChapterId, user?.id]);

  // Toggle Chapter Like (optimistic UI with rollback & rapid-click lock)
  const handleToggleChapterLike = useCallback(async () => {
    if (!currentChapter) return;
    const returnUrl = `/read?c=${currentChapter.id}`;

    if (!user) {
      showToast({
        type: "info",
        message: "Sign in with Discord to like chapters.",
        action: {
          label: "Sign In",
          href: `/login?next=${encodeURIComponent(returnUrl)}`,
        },
      });
      return;
    }

    const chapterKey = String(currentChapter.id);
    const outcome = await withActionLock(`chapter-like:${chapterKey}`, async () => {
      const snapshot = socialState;
      const nextLiked = !snapshot.viewerLiked;
      const optimisticState: ChapterSocialState = {
        ...snapshot,
        chapterId: chapterKey,
        viewerLiked: nextLiked,
        likeCount: Math.max(0, snapshot.likeCount + (nextLiked ? 1 : -1)),
      };

      setSocialState(optimisticState);
      setCachedChapterSocial(optimisticState, user.id);

      const supabase = createClient();
      const res = await setChapterLike(supabase, chapterKey, nextLiked);
      if (!res.success) {
        setSocialState(snapshot);
        setCachedChapterSocial(snapshot, user.id);
        showToast({
          type: "error",
          message: res.error || ERROR_SAVE_FAILED,
        });
      }
      return res;
    });

    void outcome;
  }, [currentChapter, user, socialState, showToast]);

  // Select / change / remove Chapter Reaction (optimistic UI with rollback & lock)
  const handleSelectChapterReaction = useCallback(
    async (nextReaction: ReactionType | null) => {
      if (!currentChapter) return;
      const returnUrl = `/read?c=${currentChapter.id}`;

      if (!user) {
        showToast({
          type: "info",
          message: "Sign in with Discord to react to chapters.",
          action: {
            label: "Sign In",
            href: `/login?next=${encodeURIComponent(returnUrl)}`,
          },
        });
        return;
      }

      const chapterKey = String(currentChapter.id);
      const outcome = await withActionLock(`chapter-reaction:${chapterKey}`, async () => {
        const snapshot = socialState;
        const prevReaction = snapshot.viewerReaction;
        if (prevReaction === nextReaction) return { success: true };

        const updatedCounts = { ...snapshot.reactionCounts };
        let nextTotal = snapshot.totalReactions;

        if (prevReaction) {
          updatedCounts[prevReaction] = Math.max(0, (updatedCounts[prevReaction] || 0) - 1);
          nextTotal = Math.max(0, nextTotal - 1);
        }
        if (nextReaction) {
          updatedCounts[nextReaction] = (updatedCounts[nextReaction] || 0) + 1;
          nextTotal += 1;
        }

        const optimisticState: ChapterSocialState = {
          ...snapshot,
          chapterId: chapterKey,
          reactionCounts: updatedCounts,
          totalReactions: nextTotal,
          viewerReaction: nextReaction,
        };

        setSocialState(optimisticState);
        setCachedChapterSocial(optimisticState, user.id);

        const supabase = createClient();
        const res = await updateChapterReaction(supabase, chapterKey, nextReaction);
        if (!res.success) {
          setSocialState(snapshot);
          setCachedChapterSocial(snapshot, user.id);
          showToast({
            type: "error",
            message: res.error || ERROR_SAVE_FAILED,
          });
        }
        return res;
      });

      void outcome;
    },
    [currentChapter, user, socialState, showToast]
  );

  const handleCommentCountDelta = useCallback(
    (delta: number) => {
      setSocialState((prev) => {
        const next: ChapterSocialState = {
          ...prev,
          commentCount: Math.max(0, prev.commentCount + delta),
        };
        setCachedChapterSocial(next, user?.id ?? null);
        return next;
      });
    },
    [user?.id]
  );

  return (
    <div className="relative min-h-screen bg-paper text-ink">
      {/* Custom Background Image Layer */}
      {customBgUrl && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-0 bg-cover bg-center bg-no-repeat pointer-events-none"
          style={{ backgroundImage: `url("${customBgUrl}")` }}
        />
      )}

      {/* Main Container (no outer z-10 stacking context so fixed drawers/popovers layer predictably) */}
      <div className="flex min-h-screen flex-col">
        {/* Navigation Bar */}
        <ChapterNavigation
          currentChapter={currentChapter}
          totalChapters={totalChaptersCount}
          hasPrev={hasPrev}
          hasNext={hasNext}
          onPrev={handlePrev}
          onNext={handleNext}
          onOpenToc={handleOpenToc}
          onOpenSettings={handleOpenSettings}
          isBookmarked={isCurrentBookmarked}
          onToggleBookmark={handleToggleBookmark}
          edition={edition}
          onChangeEdition={handleChangeEdition}
          settings={settings}
          onToggleTts={handleToggleTts}
          isTtsActive={tts.isOpen}
          ttsAvailable={ttsEnabled}
          staffRole={staffRole}
          isEditing={isEditing}
          onToggleEdit={() => setIsEditing((prev) => !prev)}
        />

        {/* Reading Canvas (reserves right padding only on desktop when sidebar is visible) */}
        <main
          className={`flex-1 transition-[padding] duration-200 ${
            sidebarVisible ? "px-3.5 sm:pl-6 sm:pr-16" : "px-3.5 sm:px-6"
          }`}
        >
          {isEditing && staffRole && payload ? (
            <ChapterEditor
              edition={edition}
              chapterId={currentChapter.id}
              initialTitle={payload.title || currentChapter.title}
              initialBlocks={payload.blocks}
              initialVersion={payload.version}
              staffRole={staffRole}
              onCancel={() => setIsEditing(false)}
              onSaved={(saved) => {
                invalidateChapterCache(edition, currentChapter.id);
                setPayload({
                  title: saved.title,
                  blocks: saved.blocks,
                  source: "override",
                  version: saved.version,
                });
                setIsEditing(false);
                showToast({
                  type: "success",
                  message: `Published Chapter ${currentChapter.number} (v${saved.version}).`,
                });
              }}
              onResetToBase={async () => {
                const res = await fetch(
                  `/api/editor/chapter?edition=${edition}&id=${currentChapter.id}`,
                  { method: "DELETE" }
                );
                if (!res.ok) {
                  const err = await res.json().catch(() => ({}));
                  showToast({
                    type: "error",
                    message: err.error || "Could not reset chapter.",
                  });
                  return;
                }
                invalidateChapterCache(edition, currentChapter.id);
                const fresh = await fetchChapterPayload(
                  { id: currentChapter.id },
                  edition,
                  { bypassCache: true }
                );
                setPayload(fresh);
                setIsEditing(false);
                showToast({
                  type: "success",
                  message: `Reset Chapter ${currentChapter.number} to original text.`,
                });
              }}
            />
          ) : (
            <ChapterContent
              chapter={
                payload?.title && payload.source === "override"
                  ? { ...currentChapter, title: payload.title }
                  : currentChapter
              }
              blocks={payload?.blocks ?? null}
              loading={loading}
              error={error}
              onRetry={handleRetryChapter}
              hasPrev={hasPrev}
              hasNext={hasNext}
              onPrev={handlePrev}
              onNext={handleNext}
              onOpenToc={handleOpenToc}
              settings={settings}
              hasCustomBg={Boolean(customBgUrl)}
              edition={edition}
              activeSentence={tts.activeSentence}
              activeWord={tts.activeWord}
            />
          )}
        </main>
      </div>

      {/* Unified Mobile Bottom Thumb Bar & Desktop Right-Side Interaction Rail */}
      <InteractionSidebar
        visible={sidebarVisible}
        onToggleVisible={handleToggleSidebarVisible}
        social={socialState}
        isBookmarked={isCurrentBookmarked}
        isCommentsOpen={isCommentsOpen}
        onToggleLike={handleToggleChapterLike}
        onOpenComments={handleOpenComments}
        onToggleBookmark={handleToggleBookmark}
        onSelectReaction={handleSelectChapterReaction}
        onOpenBookmarksModal={handleOpenBookmarks}
        user={user}
        currentChapterId={currentChapterId}
        currentChapterNumber={currentChapter.number}
        hasPrev={hasPrev}
        hasNext={hasNext}
        onPrev={handlePrev}
        onNext={handleNext}
        onOpenToc={handleOpenToc}
        onOpenSettings={handleOpenSettings}
        settings={settings}
      />

      {/* Chapter Comments Drawer (Lazy Loaded, fetches only when opened) */}
      <CommentsDrawer
        isOpen={isCommentsOpen}
        onClose={handleCloseComments}
        chapter={currentChapter}
        totalCommentCount={socialState.commentCount}
        onCommentCountDelta={handleCommentCountDelta}
        user={user}
        settings={settings}
        onShowToast={showToast}
      />

      {/* Table of Contents & Bookmarks Modal (Lazy Loaded) */}
      <ChapterSelectorModal
        isOpen={isTocOpen}
        onClose={handleCloseToc}
        chapters={chapters}
        currentChapterId={currentChapterId}
        onSelectChapter={handleSelectChapterFromModal}
        bookmarks={bookmarks}
        onRemoveBookmark={handleRemoveBookmark}
        initialTab={tocInitialTab}
        isLoading={isManifestLoading}
        bookmarkError={bookmarkError}
        onRetryBookmarks={() => user && void loadUserBookmarks(user.id)}
      />

      {/* Settings Modal (Lazy Loaded) */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={handleCloseSettings}
        settings={settings}
        onChangeSettings={handleUpdateSettings}
        customBgUrl={customBgUrl}
        onSetCustomBg={handleSetCustomBg}
      />

      {/* Paradee 1.3 Read Aloud Player Bar */}
      <TtsPlayerBar
        isOpen={tts.isOpen}
        status={tts.status}
        error={tts.error}
        voice={tts.voice}
        speed={tts.speed}
        currentIndex={tts.currentIndex}
        totalSentences={tts.totalSentences}
        onTogglePlay={tts.togglePlay}
        onPrev={tts.prevSentence}
        onNext={tts.nextSentence}
        onChangeVoice={tts.setVoice}
        onChangeSpeed={tts.setSpeed}
        onClose={tts.closePlayer}
      />

      {/* Floating Toast Notification */}
      {toastNotice && (
        <div
          role={toastNotice.type === "error" ? "alert" : "status"}
          className="fixed bottom-20 left-3.5 right-3.5 sm:left-auto sm:bottom-5 sm:right-5 sm:max-w-sm z-[70] [margin-bottom:env(safe-area-inset-bottom,0px)] sm:mb-0"
        >
          <div
            className={`flex items-start gap-3 rounded-2xl border p-3.5 shadow-pop bg-surface text-xs ${
              toastNotice.type === "error"
                ? "border-danger/60 text-danger"
                : toastNotice.type === "success"
                ? "border-success/60 text-ink"
                : "border-line-strong text-ink"
            }`}
          >
            {toastNotice.type === "error" ? (
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-danger" aria-hidden="true" />
            ) : toastNotice.type === "success" ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-success" aria-hidden="true" />
            ) : (
              <LogIn className="mt-0.5 h-4 w-4 flex-shrink-0 text-accent" aria-hidden="true" />
            )}

            <div className="flex-1 min-w-0">
              <p className="leading-relaxed">{toastNotice.message}</p>
              {toastNotice.action && (
                <div className="mt-1.5">
                  {toastNotice.action.href ? (
                    <Link
                      href={toastNotice.action.href}
                      className="inline-flex min-h-[36px] items-center gap-1 text-xs font-semibold text-accent hover:underline"
                    >
                      <span>{toastNotice.action.label}</span>
                      <span aria-hidden="true">&#8594;</span>
                    </Link>
                  ) : toastNotice.action.onClick ? (
                    <button
                      type="button"
                      onClick={toastNotice.action.onClick}
                      className="inline-flex min-h-[36px] items-center gap-1 text-xs font-semibold text-accent hover:underline"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>{toastNotice.action.label}</span>
                    </button>
                  ) : null}
                </div>
              )}
              {toastNotice.actions?.length ? (
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                  {toastNotice.actions.map((action) => (
                    <button
                      key={action.label}
                      type="button"
                      onClick={action.onClick}
                      className="min-h-[36px] text-xs font-semibold text-accent hover:underline"
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => setToastNotice(null)}
              className="inline-flex h-9 w-9 sm:h-7 sm:w-7 flex-shrink-0 items-center justify-center rounded-lg text-muted hover:bg-sunken hover:text-ink"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
