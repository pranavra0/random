#!/usr/bin/env -S node --experimental-strip-types
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import {
  basename,
  dirname,
  join,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";

type Options = {
  title?: string;
  anilistId?: number;
  episode?: number;
  filePath?: string;
  json: boolean;
  files: boolean;
  debug: boolean;
  help: boolean;
};

type AniListMedia = {
  id: number;
  episodes?: number | null;
  format?: string | null;
  title?: {
    english?: string | null;
    romaji?: string | null;
    native?: string | null;
    userPreferred?: string | null;
  } | null;
};

type AniListResponse = {
  data?: {
    Page?: {
      media?: AniListMedia[];
    };
  };
  errors?: Array<{ message?: string }>;
};

type JimakuEntry = {
  id: number;
  name: string;
  english_name?: string | null;
  japanese_name?: string | null;
  anilist_id?: number | null;
  notes?: string | null;
  flags?: {
    movie?: boolean;
    unverified?: boolean;
  };
};

type JimakuFile = {
  name: string;
  url?: string;
  size?: number;
  last_modified?: string;
};

type Target = {
  title?: string;
  episode: number | null;
  filePath?: string;
  cachedAniListId?: number;
};

type Anime = {
  id: number;
  title: string;
  episodes: number | null;
  format: string | null;
};

type CoverageFile = {
  name: string;
  episodes: number[];
};

type Coverage = {
  files: CoverageFile[];
  episodes: number[];
  unclassifiedFiles: string[];
  filesByEpisode: Map<number, number>;
};

class CliError extends Error {}

const ANILIST_URL = "https://graphql.anilist.co";
const JIMAKU_URL = "https://jimaku.cc/api";
const REQUEST_TIMEOUT_MS = 15_000;
const MPV_SOCKET_TIMEOUT_MS = 1_000;
const SPINNER_FRAMES = ["|", "/", "-", "\\"];
const MPV_SOCKET = process.env.MPV_SOCKET ?? "/tmp/mpv-socket";
const MPV_CONFIG_PATH = join(
  homedir(),
  ".var/app/io.mpv.Mpv/config/mpv/script-opts/mpv-subversive.conf",
);
const NATIVE_MPV_CONFIG_PATH = join(
  homedir(),
  ".config/mpv/script-opts/mpv-subversive.conf",
);

const ANILIST_QUERY = `
  query AnimeLookup($id: Int, $search: String) {
    Page(page: 1, perPage: 10) {
      media(id: $id, search: $search, type: ANIME) {
        id
        episodes
        format
        title {
          english
          romaji
          native
          userPreferred
        }
      }
    }
  }
`;

const HELP = `Usage:
  ./subs.ts                         Check the anime currently open in mpv
  ./subs.ts "Show title" [episode]  Check a show directly
  ./subs.ts --title TITLE            Check a show by title
  ./subs.ts --id ANILIST_ID         Check a show by AniList ID
  ./subs.ts --file PATH              Parse a local anime filename

Options:
  -e, --episode NUMBER  Highlight coverage for one episode
  -f, --file PATH       Use a file instead of the mpv IPC socket
  -t, --title TITLE     Override the title parsed from mpv or --file
  -i, --id ID           Use an AniList ID and skip title matching
      --files           List the subtitle filenames behind the coverage
      --json             Print machine-readable JSON
  -h, --help            Show this help

The Jimaku token is read from JIMAKU_API_TOKEN or the mpv-subversive
Flatpak config. The existing .anilist.id sidecar is used when available.
`;

function parseInteger(value: string, option: string, minimum = 0): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new CliError(`${option} must be an integer >= ${minimum}.`);
  }
  return parsed;
}

function valueAfter(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new CliError(`${option} requires a value.`);
  }
  return value;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    json: false,
    files: false,
    debug: false,
    help: false,
  };
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--files":
        options.files = true;
        break;
      case "--debug":
        options.debug = true;
        break;
      case "-e":
      case "--episode":
        options.episode = parseInteger(valueAfter(argv, index, arg), arg);
        index += 1;
        break;
      case "-f":
      case "--file":
        options.filePath = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "-t":
      case "--title":
        options.title = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "-i":
      case "--id":
        options.anilistId = parseInteger(valueAfter(argv, index, arg), arg, 1);
        index += 1;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new CliError(`Unknown option "${arg}".`);
        }
        positionals.push(arg);
    }
  }

  if (positionals.length > 2) {
    throw new CliError("Expected a title and optional episode number.");
  }
  if (options.title && positionals.length > 0) {
    throw new CliError("Use either --title or a positional title, not both.");
  }
  if (options.anilistId && positionals.length > 0) {
    throw new CliError("Use either --id or a positional title, not both.");
  }

  options.title ??= positionals[0];
  if (options.episode === undefined && positionals[1] !== undefined) {
    options.episode = parseInteger(positionals[1], "Episode");
  }

  return options;
}

async function withLoadingIndicator<T>(
  label: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!process.stderr.isTTY) {
    console.error(`${label}...`);
    return operation();
  }

  let frame = 0;
  process.stderr.write(`${label} ${SPINNER_FRAMES[frame]}`);
  const interval = setInterval(() => {
    frame = (frame + 1) % SPINNER_FRAMES.length;
    process.stderr.write(`\r${label} ${SPINNER_FRAMES[frame]}`);
  }, 120);

  try {
    return await operation();
  } finally {
    clearInterval(interval);
    process.stderr.write("\r\x1b[2K");
  }
}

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

function mediaTitle(media: AniListMedia): string {
  return (
    media.title?.userPreferred?.trim() ||
    media.title?.romaji?.trim() ||
    media.title?.english?.trim() ||
    media.title?.native?.trim() ||
    `AniList ${media.id}`
  );
}

function animeFromMedia(media: AniListMedia): Anime {
  return {
    id: media.id,
    title: mediaTitle(media),
    episodes: media.episodes ?? null,
    format: media.format ?? null,
  };
}

async function fetchJson<T>(
  url: string,
  init: RequestInit,
  service: string,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CliError(`Could not reach ${service}.`);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new CliError(`${service} rejected the API key.`);
    }
    if (response.status === 429) {
      throw new CliError(`${service} rate limit reached. Try again shortly.`);
    }
    throw new CliError(`${service} returned HTTP ${response.status}.`);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new CliError(`${service} returned invalid JSON.`);
  }
}

async function fetchAniList(variables: Record<string, number | string>): Promise<AniListMedia[]> {
  const payload = await fetchJson<AniListResponse>(
    ANILIST_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: ANILIST_QUERY, variables }),
    },
    "AniList",
  );

  if (payload.errors?.length) {
    throw new CliError("AniList lookup failed.");
  }
  return payload.data?.Page?.media ?? [];
}

function pickAnime(candidates: AniListMedia[], wantedTitle: string): Anime {
  if (candidates.length === 0) {
    throw new CliError(`No AniList anime matched "${wantedTitle}".`);
  }

  const wanted = normalizeTitle(wantedTitle);
  const exact = candidates.filter((candidate) => {
    const titles = [
      candidate.title?.userPreferred,
      candidate.title?.romaji,
      candidate.title?.english,
      candidate.title?.native,
    ];
    return titles.some((title) => title && normalizeTitle(title) === wanted);
  });

  if (exact.length === 1) return animeFromMedia(exact[0]);
  if (candidates.length === 1) return animeFromMedia(candidates[0]);

  const choices = candidates
    .slice(0, 8)
    .map((candidate) => `${candidate.id}: ${mediaTitle(candidate)}`)
    .join("; ");
  throw new CliError(`Ambiguous AniList title "${wantedTitle}". Choose an ID: ${choices}`);
}

async function findAnime(target: Target, anilistId?: number): Promise<Anime> {
  if (anilistId !== undefined) {
    const matches = await fetchAniList({ id: anilistId });
    if (matches.length === 0) {
      throw new CliError(`No AniList anime found for ID ${anilistId}.`);
    }
    return animeFromMedia(matches[0]);
  }

  if (!target.title) {
    throw new CliError("Could not determine an anime title.");
  }
  return pickAnime(await fetchAniList({ search: target.title }), target.title);
}

async function loadJimakuToken(): Promise<string> {
  const fromEnvironment = process.env.JIMAKU_API_TOKEN ?? process.env.JIMAKU_API_KEY;
  if (fromEnvironment?.trim()) return fromEnvironment.trim();

  const configPaths = [
    process.env.JIMAKU_CONFIG,
    MPV_CONFIG_PATH,
    NATIVE_MPV_CONFIG_PATH,
  ].filter((path): path is string => Boolean(path));

  for (const configPath of [...new Set(configPaths)]) {
    let contents: string;
    try {
      contents = await readFile(configPath, "utf8");
    } catch {
      continue;
    }

    const token = contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("API_TOKEN="))
      ?.slice("API_TOKEN=".length)
      .trim();
    if (token) return token;
  }

  throw new CliError(
    "No Jimaku API token found. Set JIMAKU_API_TOKEN or configure API_TOKEN in mpv-subversive.conf.",
  );
}

async function fetchJimaku<T>(path: string, token: string): Promise<T> {
  return fetchJson<T>(
    `${JIMAKU_URL}${path}`,
    {
      headers: {
        accept: "application/json",
        authorization: token,
      },
    },
    "Jimaku",
  );
}

function mpvPathFromProperty(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (value.startsWith("file://")) {
    try {
      return fileURLToPath(value);
    } catch {
      return value;
    }
  }
  return value;
}

async function queryMpvPath(socketPath: string): Promise<string> {
  return new Promise((resolvePath, reject) => {
    const requestId = `${Date.now()}-${Math.random()}`;
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      callback();
    };

    const timeout = setTimeout(() => {
      finish(() => reject(new CliError(`Could not reach mpv at ${socketPath}.`)));
    }, MPV_SOCKET_TIMEOUT_MS);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          command: ["get_property", "path"],
          request_id: requestId,
        })}\n`,
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line) continue;

        let message: { request_id?: string; error?: string; data?: unknown };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (message.request_id !== requestId) continue;
        if (message.error !== "success") {
          finish(() => reject(new CliError(`mpv rejected the property request: ${message.error}.`)));
          return;
        }

        const path = mpvPathFromProperty(message.data);
        if (!path) {
          finish(() => reject(new CliError("mpv is not currently playing a file.")));
          return;
        }
        finish(() => resolvePath(path));
        return;
      }
    });
    socket.on("error", () => {
      finish(() => reject(new CliError(`Could not reach mpv at ${socketPath}.`)));
    });
    socket.on("close", () => {
      if (!settled) {
        finish(() => reject(new CliError(`mpv closed the IPC socket at ${socketPath}.`)));
      }
    });
  });
}

async function currentMpvPath(): Promise<string> {
  const sockets = [...new Set([MPV_SOCKET, "/tmp/mpv-socket"])]
    .filter(Boolean);
  let lastError: unknown;

  for (const socketPath of sockets) {
    try {
      return await queryMpvPath(socketPath);
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new CliError("Could not determine the current mpv file.");
}

function sanitizeFilename(filename: string): string {
  return filename
    .replace(/\.[^.]+$/, "")
    .replace(/_/g, " ")
    .replace(/\./g, " ")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/720[pP]|480[pP]|1080[pP]|[xX]26[45]|[bB]lu[-]?[rR]ay/gi, "")
    .replace(/1920x1080|Hi10P|FLAC|AAC/gi, "")
    .trim();
}

function parseMediaFilename(filename: string): { title: string; episode: number | null } {
  const sanitized = sanitizeFilename(filename);
  const matchers: Array<RegExp> = [
    /^(.+?)[Ss]\d+[Ee]?(\d+)/,
    /^(.+?)[Ee]?[Pp]?\s+(\d+)$/,
    /^(.+?)[\s-](\d+)(?:\D.*)?$/,
    /^(\d+)\s*(.+)$/,
  ];

  for (const matcher of matchers) {
    const match = sanitized.match(matcher);
    if (!match) continue;
    if (matcher.source.startsWith("^(\\d+)")) {
      return { title: match[2].trim(), episode: Number(match[1]) };
    }
    return { title: match[1].trim(), episode: Number(match[2]) };
  }

  return { title: sanitized, episode: null };
}

function filenameForPath(path: string): string {
  try {
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(path) && !path.startsWith("file://")) {
      const url = new URL(path);
      return decodeURIComponent(url.pathname.split("/").pop() ?? path);
    }
  } catch {
    // Fall through to the platform path handling.
  }
  return basename(path);
}

async function cachedAniListId(filePath?: string): Promise<number | undefined> {
  if (!filePath || /^[a-z][a-z\d+.-]*:\/\//i.test(filePath)) return undefined;

  try {
    const value = (await readFile(join(dirname(filePath), ".anilist.id"), "utf8")).trim();
    return /^\d+$/.test(value) ? Number(value) : undefined;
  } catch {
    return undefined;
  }
}

async function resolveTarget(options: Options): Promise<Target> {
  let filePath = options.filePath ? resolve(options.filePath) : undefined;
  let parsedFile: { title: string; episode: number | null } | undefined;

  if (!filePath && !options.title && options.anilistId === undefined) {
    filePath = await currentMpvPath();
  }
  if (filePath) {
    parsedFile = parseMediaFilename(filenameForPath(filePath));
  }

  const title = options.title ?? parsedFile?.title;
  const episode = options.episode ?? parsedFile?.episode ?? null;
  return {
    title,
    episode,
    filePath,
    cachedAniListId: await cachedAniListId(filePath),
  };
}

function expandEpisodeRange(first: number, second?: number): number[] {
  if (second === undefined || second === first) return [first];
  const start = Math.min(first, second);
  const end = Math.max(first, second);
  if (end - start > 100) return [first, second];
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function episodesFromFilename(filename: string): number[] {
  const seasonEpisode = /\bS\d{1,2}E0*(\d{1,3})(?:\s*[-–]\s*E?0*(\d{1,3}))?\b/i.exec(
    filename,
  );
  if (seasonEpisode) {
    return expandEpisodeRange(Number(seasonEpisode[1]), seasonEpisode[2] && Number(seasonEpisode[2]));
  }

  const labeledEpisode = /\b(?:EPISODE|EP|E)\s*0*(\d{1,3})(?:\s*[-–]\s*E?0*(\d{1,3}))?\b/i.exec(
    filename,
  );
  if (labeledEpisode) {
    return expandEpisodeRange(Number(labeledEpisode[1]), labeledEpisode[2] && Number(labeledEpisode[2]));
  }

  const range = /(?:^|[\s._-])0*(\d{1,3})\s*[-–]\s*0*(\d{1,3})(?=[^\d]|$)/.exec(
    filename,
  );
  if (range) return expandEpisodeRange(Number(range[1]), Number(range[2]));

  const separatedEpisode =
    /(?:^|[\s._-])0*(\d{1,3})(?=\s*(?:\([^)]*\)\s*)?(?:\.[^.]+)?$)/.exec(
      filename,
    );
  return separatedEpisode ? [Number(separatedEpisode[1])] : [];
}

function analyzeCoverage(files: JimakuFile[]): Coverage {
  const coverageFiles: CoverageFile[] = [];
  const episodes = new Set<number>();
  const unclassifiedFiles: string[] = [];
  const filesByEpisode = new Map<number, number>();

  for (const file of files) {
    const fileEpisodes = [...new Set(episodesFromFilename(file.name))].sort((a, b) => a - b);
    coverageFiles.push({ name: file.name, episodes: fileEpisodes });
    if (fileEpisodes.length === 0) {
      unclassifiedFiles.push(file.name);
      continue;
    }

    for (const episode of fileEpisodes) {
      episodes.add(episode);
      filesByEpisode.set(episode, (filesByEpisode.get(episode) ?? 0) + 1);
    }
  }

  return {
    files: coverageFiles,
    episodes: [...episodes].sort((a, b) => a - b),
    unclassifiedFiles,
    filesByEpisode,
  };
}

function formatRanges(values: number[]): string {
  if (values.length === 0) return "none";

  const ranges: string[] = [];
  let start = values[0];
  let previous = values[0];
  for (const value of values.slice(1)) {
    if (value === previous + 1) {
      previous = value;
      continue;
    }
    ranges.push(start === previous ? `${start}` : `${start}–${previous}`);
    start = value;
    previous = value;
  }
  ranges.push(start === previous ? `${start}` : `${start}–${previous}`);
  return ranges.join(", ");
}

async function loadJimakuFiles(
  animeId: number,
  token: string,
): Promise<{ entries: JimakuEntry[]; files: JimakuFile[] }> {
  const entries = await fetchJimaku<JimakuEntry[]>(
    `/entries/search?anilist_id=${animeId}`,
    token,
  );
  const uniqueEntries = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  const files: JimakuFile[] = [];

  for (const entry of uniqueEntries) {
    const entryFiles = await fetchJimaku<JimakuFile[]>(
      `/entries/${encodeURIComponent(entry.id)}/files`,
      token,
    );
    files.push(...entryFiles);
  }

  return { entries: uniqueEntries, files };
}

function formatFileEpisodes(episodes: number[]): string {
  return episodes.length ? formatRanges(episodes) : "unclassified";
}

function printReport(
  target: Target,
  anime: Anime,
  entries: JimakuEntry[],
  coverage: Coverage,
  listFiles: boolean,
): void {
  const episodeLabel = target.episode === null ? "" : ` · episode ${target.episode}`;
  console.log(`${anime.title}${episodeLabel}`);
  console.log(`AniList: ${anime.id}`);
  console.log(`Jimaku entries: ${entries.length ? entries.map((entry) => entry.name).join(", ") : "none"}`);

  if (coverage.files.length === 0) {
    console.log("Subtitles: no files found");
    return;
  }

  console.log(`Subtitles: yes (${coverage.files.length} files)`);
  console.log(`Episodes: ${formatRanges(coverage.episodes)}`);
  if (target.episode !== null) {
    const count = coverage.filesByEpisode.get(target.episode) ?? 0;
    console.log(
      `Current episode: ${count ? `covered (${count} files)` : "not covered"}`,
    );
  }
  if (coverage.unclassifiedFiles.length) {
    console.log(`Unclassified filenames: ${coverage.unclassifiedFiles.length}`);
  }

  if (listFiles) {
    console.log("Files:");
    for (const file of coverage.files.sort((a, b) => a.name.localeCompare(b.name))) {
      console.log(`  ${formatFileEpisodes(file.episodes).padEnd(12)} ${file.name}`);
    }
  }
}

function reportJson(
  target: Target,
  anime: Anime,
  entries: JimakuEntry[],
  coverage: Coverage,
): object {
  return {
    anime,
    target: {
      title: target.title ?? null,
      episode: target.episode,
      filePath: target.filePath ?? null,
    },
    entries: entries.map(({ id, name, anilist_id, english_name, japanese_name, notes, flags }) => ({
      id,
      name,
      anilistId: anilist_id ?? null,
      englishName: english_name ?? null,
      japaneseName: japanese_name ?? null,
      notes: notes ?? null,
      flags: flags ?? null,
    })),
    files: coverage.files,
    coveredEpisodes: coverage.episodes,
    unclassifiedFiles: coverage.unclassifiedFiles,
  };
}

function printDebug(error: unknown, enabled: boolean): void {
  if (enabled && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }

  const target = await resolveTarget(options);
  const cachedId = options.title ? undefined : target.cachedAniListId;
  const anime = await withLoadingIndicator("Finding AniList entry", () =>
    findAnime(target, options.anilistId ?? cachedId),
  );
  const token = await loadJimakuToken();
  const result = await withLoadingIndicator("Checking Jimaku subtitles", () =>
    loadJimakuFiles(anime.id, token),
  );
  const coverage = analyzeCoverage(result.files);

  if (options.json) {
    console.log(JSON.stringify(reportJson(target, anime, result.entries, coverage), null, 2));
    return;
  }
  printReport(target, anime, result.entries, coverage, options.files);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unexpected error.");
  printDebug(error, process.argv.includes("--debug"));
  process.exitCode = 1;
}
