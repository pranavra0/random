#!/usr/bin/env -S node --experimental-strip-types

import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";

// types

type ExternalLink = {
  url: string;
  site: string | null;
  type: string | null;
};

type Manga = {
  anilistId: number;
  title: string;
  progress: number;
  latestChapter: number | null;
  readUrl: string | null;
  titles: string[];
  externalLinks: ExternalLink[];
};

type AniListPayload = {
  data?: {
    User?: { id: number; name: string } | null;
    MediaListCollection?: {
      lists?: Array<{
        entries?: Array<{
          progress?: number | null;
          media?: {
            id: number;
            title?: {
              english?: string | null;
              romaji?: string | null;
              native?: string | null;
              userPreferred?: string | null;
            } | null;
            synonyms?: string[] | null;
            externalLinks?: ExternalLink[] | null;
          } | null;
        }>;
      }>;
    } | null;
  };
  errors?: Array<{ message?: string }>;
};

type MangaDexResponse = {
  data?: Array<{
    id?: string;
    attributes?: {
      title?: Record<string, string>;
      altTitles?: Array<Record<string, string>>;
    };
  }>;
};

type MangaDexFeedResponse = {
  data?: Array<{
    attributes?: {
      chapter?: string | null;
      publishAt?: string | null;
      readableAt?: string | null;
    };
  }>;
};

const ANILIST_URL = "https://graphql.anilist.co";
const MANGADEX_API_URL = "https://api.mangadex.org";
const REQUEST_TIMEOUT_MS = 15_000;

class CliError extends Error {}

// config

async function readSecret(): Promise<string> {
  let contents: string;
  try {
    contents = await readFile(".al-secret", "utf8");
  } catch {
    throw new CliError("Missing .al-secret");
  }

  const username = contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("ANILIST_USERNAME="))
    ?.slice("ANILIST_USERNAME=".length)
    .trim();

  if (!username) {
    throw new CliError("Missing ANILIST_USERNAME in .al-secret");
  }
  return username;
}

// AniList

const CURRENT_MANGA_QUERY = `
  query CurrentManga($username: String!, $type: MediaType!, $status: MediaListStatus!) {
    User(name: $username) {
      id
      name
    }
    MediaListCollection(
      userName: $username
      type: $type
      status: $status
      perChunk: 500
    ) {
      lists {
        entries {
          progress
          media {
            id
            title {
              english
              romaji
              native
              userPreferred
            }
            synonyms
            externalLinks {
              url
              site
              type
            }
          }
        }
      }
    }
  }
`;

async function fetchAniList(
  query: string,
  variables: Record<string, string | number>,
): Promise<AniListPayload["data"]> {
  let response: Response;
  try {
    response = await fetch(ANILIST_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CliError("Could not reach AniList.");
  }

  if (!response.ok) {
    throw new CliError("Could not reach AniList.");
  }

  let payload: AniListPayload;
  try {
    payload = (await response.json()) as AniListPayload;
  } catch {
    throw new CliError("Could not reach AniList.");
  }

  if (payload.errors?.length) {
    throw new CliError("AniList request failed.");
  }
  return payload.data;
}

function uniqueNonEmpty(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter(Boolean) as string[])];
}

async function fetchCurrentManga(username: string): Promise<Manga[]> {
  const data = await fetchAniList(CURRENT_MANGA_QUERY, {
    username,
    type: "MANGA",
    status: "CURRENT",
  });

  if (!data?.User) {
    throw new CliError(`AniList user "${username}" was not found.`);
  }

  const entries = data.MediaListCollection?.lists?.flatMap((list) => list.entries ?? []) ?? [];
  return entries.flatMap((entry) => {
    const media = entry.media;
    if (!media) return [];

    const titleValues = media.title
      ? [media.title.english, media.title.romaji, media.title.native, media.title.userPreferred]
      : [];
    const titles = uniqueNonEmpty([...titleValues, ...(media.synonyms ?? [])]);
    const title = media.title?.userPreferred?.trim() || titles[0] || `Manga ${media.id}`;
    const externalLinks = (media.externalLinks ?? []).filter(
      (link): link is ExternalLink => typeof link?.url === "string" && link.url.length > 0,
    );

    return [
      {
        anilistId: media.id,
        title,
        progress: Math.max(0, Number(entry.progress ?? 0)),
        latestChapter: null,
        readUrl: null,
        titles: uniqueNonEmpty([title, ...titles]),
        externalLinks,
      },
    ];
  });
}

// latest chapter lookup

function normalizeTitle(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function mangaDexIdFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "mangadex.org" && !parsed.hostname.endsWith(".mangadex.org")) {
      return null;
    }
    const match = parsed.pathname.match(/\/(?:title|manga)\/([0-9a-f-]{36})/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

async function fetchMangaDex<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(`${MANGADEX_API_URL}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: "text/html, application/rss+xml, application/xml" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

const OFFICIAL_RSS_PAGE_HOSTS: Record<string, true> = {
  "pocket.shonenmagazine.com": true,
};

function isOfficialRssPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && OFFICIAL_RSS_PAGE_HOSTS[parsed.hostname] === true;
  } catch {
    return false;
  }
}

function mangaDexTitles(item: NonNullable<MangaDexResponse["data"]>[number]): string[] {
  const titleValues = Object.values(item.attributes?.title ?? {});
  const alternateValues = (item.attributes?.altTitles ?? []).flatMap((titles) => Object.values(titles));
  return uniqueNonEmpty([...titleValues, ...alternateValues]);
}

function mangaDexPrimaryTitle(item: NonNullable<MangaDexResponse["data"]>[number]): string {
  return Object.values(item.attributes?.title ?? {})[0] ?? "";
}

function isDerivativeMangaDexTitle(title: string): boolean {
  return /\b(?:fan colored|official colored|colored|twitter extras?|extras?|special|spin[- ]?off|side story)\b/i.test(title);
}

async function findMangaDexId(manga: Manga): Promise<string | null> {
  const linkedId = manga.externalLinks.map((link) => mangaDexIdFromUrl(link.url)).find(Boolean);
  if (linkedId) return linkedId;

  const wantedTitles = new Set(manga.titles.map(normalizeTitle).filter(Boolean));
  const queries = uniqueNonEmpty([manga.title, ...manga.titles]).slice(0, 8);
  const matches = new Map<string, { primaryTitle: string; primaryExact: boolean }>();

  for (const query of queries) {
    const url = new URL(`${MANGADEX_API_URL}/manga`);
    url.searchParams.set("title", query);
    url.searchParams.set("limit", "10");
    const result = await fetchMangaDex<MangaDexResponse>(`${url.pathname}${url.search}`);

    for (const item of result?.data ?? []) {
      if (!item.id) continue;
      const primaryTitle = mangaDexPrimaryTitle(item);
      const candidateTitles = mangaDexTitles(item).map(normalizeTitle);
      if (candidateTitles.some((candidate) => wantedTitles.has(candidate))) {
        const primaryExact = wantedTitles.has(normalizeTitle(primaryTitle));
        const previous = matches.get(item.id);
        if (!previous || primaryExact) {
          matches.set(item.id, { primaryTitle, primaryExact });
        }
      }
    }
  }

  const candidates = [...matches.entries()];
  const exactPrimary = candidates.filter(([, match]) => match.primaryExact);
  if (exactPrimary.length === 1) return exactPrimary[0][0];

  const baseTitles = candidates.filter(([, match]) => !isDerivativeMangaDexTitle(match.primaryTitle));
  return baseTitles.length === 1 ? baseTitles[0][0] : null;
}
function parseChapter(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const chapter = Number(trimmed);
  return Number.isFinite(chapter) ? chapter : null;
}

function chapterFromTitle(value: string): number | null {
  const bracketed = value.match(/[【\[][^0-9]{0,32}(\d+(?:\.\d+)?)[】\]]/);
  if (bracketed) return parseChapter(bracketed[1]);
  const labeled = value.match(/\b(?:chapter|episode)\s*#?\s*(\d+(?:\.\d+)?)/i);
  return labeled ? parseChapter(labeled[1]) : null;
}

async function getLatestOfficialChapter(manga: Manga): Promise<number | null> {
  for (const link of manga.externalLinks) {
    if (!isOfficialRssPage(link.url)) continue;
    const page = await fetchText(link.url);
    if (!page) continue;

    const rssLinks = page.match(
      /(?:https?:\/\/[^"'<>\s]+|\/)static\/rss\/[^"'<>\s]+\/feed\.xml/g,
    ) ?? [];
    for (const rssLink of rssLinks) {
      const rssUrl = new URL(rssLink, link.url).href;
      const feed = await fetchText(rssUrl);
      if (!feed) continue;

      const chapters = [...feed.matchAll(/<item\b[\s\S]*?<\/item>/gi)]
        .map((item) => item[0].match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "")
        .map((title) => chapterFromTitle(title))
        .filter((chapter): chapter is number => chapter !== null);
      if (chapters.length) return Math.max(...chapters);
    }
  }
  return null;
}

async function getLatestChapter(manga: Manga): Promise<number | null> {
  const officialChapter = await getLatestOfficialChapter(manga);
  if (officialChapter !== null) return officialChapter;

  const mangaDexId = await findMangaDexId(manga);
  if (!mangaDexId) return null;

  const path = `/manga/${encodeURIComponent(mangaDexId)}/feed?limit=500&order[chapter]=desc&includeFutureUpdates=0`;
  const result = await fetchMangaDex<MangaDexFeedResponse>(path);
  const chapters = (result?.data ?? [])
    .map((chapter) => {
      const published = chapter.attributes?.publishAt ?? chapter.attributes?.readableAt;
      if (published && Date.parse(published) > Date.now()) return null;
      return parseChapter(chapter.attributes?.chapter);
    })
    .filter((chapter): chapter is number => chapter !== null);

  return chapters.length ? Math.max(...chapters) : null;
}

// reading links

const LEGAL_READING_HOSTS: Record<string, true> = {
  "azuki.co": true,
  "comikey.com": true,
  "crunchyroll.com": true,
  "global.bookwalker.jp": true,
  "kodansha.us": true,
  "k-manga.com": true,
  "lezhinus.com": true,
  "mangamo.com": true,
  "mangaplus.shueisha.co.jp": true,
  "omoi.com": true,
  "pocket.shonenmagazine.com": true,
  "tapas.io": true,
  "tappytoon.com": true,
  "webtoons.com": true,
  "viz.com": true,
};

const legalReadingHosts = Object.keys(LEGAL_READING_HOSTS);

function isLegalReadingLink(link: ExternalLink): boolean {
  try {
    const url = new URL(link.url);
    if (url.protocol !== "https:") return false;
    const hostname = url.hostname.toLowerCase();
    return legalReadingHosts.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`),
    );
  } catch {
    return false;
  }
}

async function getReadUrl(manga: Manga): Promise<string | null> {
  return manga.externalLinks.find(isLegalReadingLink)?.url ?? null;
}

// formatting

function formatManga(manga: Manga, titleWidth: number): string {
  const latest = manga.latestChapter;
  const title = manga.title.padEnd(titleWidth);
  if (latest === null) {
    return `${title}  ${manga.progress} → ?  ?`;
  }

  const unread = Math.max(0, latest - manga.progress);
  const marker = unread > 0 ? `+${unread}` : "✓";
  return `${title}  ${manga.progress} → ${latest}  ${marker}`;
}

function sortManga(manga: Manga[]): Manga[] {
  return [...manga].sort((a, b) => {
    const unreadA = a.latestChapter === null ? null : Math.max(0, a.latestChapter - a.progress);
    const unreadB = b.latestChapter === null ? null : Math.max(0, b.latestChapter - b.progress);
    if (unreadA === null && unreadB !== null) return 1;
    if (unreadA !== null && unreadB === null) return -1;
    if (unreadA !== null && unreadB !== null && unreadA !== unreadB) return unreadB - unreadA;
    return a.title.localeCompare(b.title);
  });
}

function printManga(manga: Manga[]): void {
  const titleWidth = Math.max(...manga.map((item) => item.title.length));
  for (const item of sortManga(manga)) {
    console.log(formatManga(item, titleWidth));
  }
}

function printUnread(manga: Manga[]): void {
  const titleWidth = Math.max(...manga.map((item) => item.title.length));
  for (const item of sortManga(manga)) {
    const unread = Math.max(0, (item.latestChapter ?? item.progress) - item.progress);
    console.log(`${item.title.padEnd(titleWidth)}  +${unread}`);
  }
}

// CLI

function unreadCount(manga: Manga[]): number {
  return manga.reduce((total, item) => {
    if (item.latestChapter === null) return total;
    return total + Math.max(0, item.latestChapter - item.progress);
  }, 0);
}

function resolveManga(query: string, manga: Manga[]): Manga | null {
  const wanted = normalizeTitle(query);
  const matches = manga.filter((item) => item.titles.some((title) => normalizeTitle(title) === wanted));
  return matches.length === 1 ? matches[0] : null;
}

function openReadUrl(url: string): void {
  const [command, args] = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}


function printDebug(error: unknown): void {
  if (process.argv.includes("--debug") && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--debug");
  const command = args[0] ?? "";
  if (command && command !== "unread" && command !== "open") {
    throw new CliError(`Unknown command "${command}".`);
  }

  const username = await readSecret();
  const manga = await fetchCurrentManga(username);

  if (command === "open") {
    const query = args.slice(1).join(" ");
    if (!query) throw new CliError("Usage: al open <manga title>");
    const match = await resolveManga(query, manga);
    if (!match) throw new CliError(`Could not uniquely match manga "${query}".`);
    match.readUrl = await getReadUrl(match);
    if (!match.readUrl) throw new CliError(`No legal reading link found for ${match.title}.`);
    await openReadUrl(match.readUrl);
    return;
  }

  const enriched = await Promise.all(
    manga.map(async (item) => {
      const [latestResult, readUrlResult] = await Promise.allSettled([
        getLatestChapter(item),
        getReadUrl(item),
      ]);
      item.latestChapter = latestResult.status === "fulfilled" ? latestResult.value : null;
      item.readUrl = readUrlResult.status === "fulfilled" ? readUrlResult.value : null;
      if (item.latestChapter === null) {
        console.error(`Could not determine latest chapter for ${item.title}.`);
      }
      return item;
    }),
  );

  if (enriched.length === 0) {
    console.log("No manga currently being read.");
    return;
  }

  if (command === "unread") {
    const unread = sortManga(enriched).filter(
      (item) => item.latestChapter !== null && item.latestChapter > item.progress,
    );
    console.log(`${unread.length} manga have new chapters`);
    console.log();
    printUnread(unread);
    console.log();
    console.log(`${unreadCount(unread)} unread chapters`);
    return;
  }

  printManga(enriched);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unexpected error.";
  console.error(message);
  printDebug(error);
  process.exitCode = 1;
}
