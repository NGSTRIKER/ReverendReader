import { NovelEdition } from "@/types/novel";

export function parseNovelEdition(raw?: string | string[] | null): NovelEdition {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === "ar" || value === "arabic") return "ar";
  if (value === "zh" || value === "raw") return "zh";
  return "en";
}

export function getEditionHtmlLang(edition: NovelEdition): string {
  if (edition === "zh") return "zh-Hans";
  if (edition === "ar") return "ar";
  return "en";
}

export const EDITION_ASSET_MAP: Record<
  NovelEdition,
  {
    manifestFile: string;
    novelFile: string;
    manifestUrl: string;
  }
> = {
  en: {
    manifestFile: "chapters.json",
    novelFile: "novel.txt",
    manifestUrl: "/chapters.json",
  },
  zh: {
    manifestFile: "chapters-zh.json",
    novelFile: "novel-zh.txt",
    manifestUrl: "/chapters-zh.json",
  },
  ar: {
    manifestFile: "chapters-ar.json",
    novelFile: "novel-ar.txt",
    manifestUrl: "/chapters-ar.json",
  },
};
