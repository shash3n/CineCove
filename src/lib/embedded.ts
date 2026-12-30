import type { FFmpeg } from "@ffmpeg/ffmpeg";
import type { Cue } from "../types";
import { parseSubtitles } from "./subtitles";

export interface EmbeddedTrack {
  index: number;
  type: "audio" | "subtitle";
  codec: string;
  language: string;
  title: string;
  default: boolean;
  supported: boolean;
}
export interface MediaProbe {
  tracks: EmbeddedTrack[];
  width: number;
  height: number;
  duration: number;
}
export type TrackTaskPriority = "background" | "playback" | "interactive";
export class TrackCancelledError extends Error {
  constructor() {
    super("Track operation cancelled.");
    this.name = "AbortError";
  }
}
export const isTrackCancelled = (error: unknown) =>
  error instanceof Error &&
  (error.name === "AbortError" ||
    error.message === "Track operation cancelled.");
export interface TrackMediaService {
  readonly audioWindowSeconds?: number;
  readonly subtitleWindowSeconds?: number;
  probe(): Promise<MediaProbe>;
  subtitles(track: EmbeddedTrack): Promise<Cue[]>;
  subtitlesWindow?(
    track: EmbeddedTrack,
    start: number,
    seconds: number,
    priority?: TrackTaskPriority,
  ): Promise<Cue[]>;
  audioSegment(
    track: EmbeddedTrack,
    start: number,
    seconds?: number,
    priority?: TrackTaskPriority,
  ): Promise<Blob>;
  /** Drop active extraction work while keeping already completed caches. */
  interrupt?(): void;
  dispose(): void;
}
const textCodecs = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "webvtt",
  "mov_text",
  "text",
]);
export function trackLabel(t: EmbeddedTrack) {
  return `${t.title || t.language || (t.type === "audio" ? "Audio" : "Subtitles")} · ${t.codec.toUpperCase()}${t.default ? " · Default" : ""}`;
}
/** The browser plays the first supported audio stream natively. Extracting a
 * default track is only useful when it differs from that native stream. */
export function audioTrackToExtract(tracks: EmbeddedTrack[]) {
  const audio = tracks.filter((t) => t.type === "audio" && t.supported);
  const preferred = audio.find((t) => t.default);
  return preferred && preferred !== audio[0] ? preferred : undefined;
}
interface QueuedTask {
  priority: number;
  generation: number;
  epoch: number;
  settled: boolean;
  run: (engine: FFmpeg, input: string) => Promise<unknown>;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
}
const priorityRank: Record<TrackTaskPriority, number> = {
  background: 0,
  playback: 1,
  interactive: 2,
};
/** WORKERFS provides seekable, read-only File access. Video bytes never enter MEMFS. */
export class EmbeddedMediaService {
  readonly audioWindowSeconds = 30;
  readonly subtitleWindowSeconds = 300;
  readonly subtitleWindowOverlapSeconds = 60;
  private engine?: FFmpeg;
  private initialization?: Promise<FFmpeg>;
  private active?: QueuedTask;
  private pending: QueuedTask[] = [];
  private generation = 0;
  private epoch = 0;
  private subtitleCache = new Map<number, Cue[]>();
  private pendingSubtitles = new Map<number, Promise<Cue[]>>();
  private subtitleWindowCache = new Map<string, Promise<Cue[]>>();
  private audioCache = new Map<string, Promise<Blob>>();
  constructor(private file: File) {}
  dispose() {
    this.generation++;
    this.cancelWork(new TrackCancelledError());
    this.subtitleCache.clear();
    this.pendingSubtitles.clear();
    this.subtitleWindowCache.clear();
    this.audioCache.clear();
  }
  /** Cancel any in-flight operation without discarding completed results. */
  interrupt() {
    this.cancelWork(new TrackCancelledError());
    this.pendingSubtitles.clear();
  }
  private resetEngine() {
    const engine = this.engine;
    this.engine = undefined;
    this.initialization = undefined;
    try {
      engine?.terminate();
    } catch {
      /* The worker may already have been terminated. */
    }
  }
  private cancelWork(error: Error) {
    this.epoch++;
    const pending = this.pending.splice(0);
    for (const item of pending) {
      if (item.settled) continue;
      item.settled = true;
      item.reject(error);
    }
    const active = this.active;
    this.active = undefined;
    if (active && !active.settled) {
      active.settled = true;
      active.reject(error);
    }
    this.resetEngine();
  }
  private load() {
    if (!this.initialization) {
      const generation = this.generation;
      const epoch = this.epoch;
      const cancelled = () =>
        generation !== this.generation || epoch !== this.epoch;
      const initialization = (async () => {
        const { FFmpeg, FFFSType } = await import("@ffmpeg/ffmpeg");
        if (cancelled()) throw new TrackCancelledError();
        const engine = new FFmpeg();
        if (cancelled()) {
          engine.terminate();
          throw new TrackCancelledError();
        }
        this.engine = engine;
        await engine.load({
          coreURL: new URL("/ffmpeg/ffmpeg-core.js", document.baseURI).href,
          wasmURL: new URL("/ffmpeg/ffmpeg-core.wasm", document.baseURI).href,
        });
        await engine.createDir("/source");
        await engine.mount(
          FFFSType.WORKERFS,
          { files: [this.file] },
          "/source",
        );
        if (cancelled()) {
          engine.terminate();
          if (this.engine === engine) this.engine = undefined;
          throw new TrackCancelledError();
        }
        return engine;
      })().catch((e) => {
        if (this.initialization === initialization) {
          this.initialization = undefined;
          if (generation === this.generation && epoch === this.epoch)
            this.resetEngine();
        }
        throw e;
      });
      this.initialization = initialization;
    }
    return this.initialization;
  }
  private preemptActive() {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    if (!active.settled) {
      active.settled = true;
      active.reject(new TrackCancelledError());
    }
    // Keep queued work valid while invalidating the active task's engine load.
    this.epoch++;
    for (const item of this.pending) item.epoch = this.epoch;
    this.resetEngine();
  }
  private pump() {
    while (!this.active) {
      let best = -1;
      for (let i = 0; i < this.pending.length; i++) {
        if (
          best < 0 ||
          this.pending[i].priority > this.pending[best].priority
        )
          best = i;
      }
      if (best < 0) return;
      const item = this.pending.splice(best, 1)[0];
      if (item.settled) continue;
      if (
        item.generation !== this.generation ||
        item.epoch !== this.epoch
      ) {
        item.settled = true;
        item.reject(new TrackCancelledError());
        continue;
      }
      this.active = item;
      void this.run(item);
    }
  }
  private async run(item: QueuedTask) {
    try {
      const engine = await this.load();
      if (
        this.active !== item ||
        item.settled ||
        item.generation !== this.generation ||
        item.epoch !== this.epoch
      )
        throw new TrackCancelledError();
      const result = await item.run(engine, "/source/" + this.file.name);
      if (this.active === item) this.active = undefined;
      if (!item.settled) {
        item.settled = true;
        item.resolve(result);
      }
    } catch (error) {
      if (this.active === item) this.active = undefined;
      if (!item.settled) {
        item.settled = true;
        item.reject(error);
      }
    } finally {
      this.pump();
    }
  }
  private task<T>(
    fn: (engine: FFmpeg, input: string) => Promise<T>,
    priority: TrackTaskPriority = "playback",
  ): Promise<T> {
    const generation = this.generation;
    const epoch = this.epoch;
    return new Promise<T>((resolve, reject) => {
      const item: QueuedTask = {
        priority: priorityRank[priority],
        generation,
        epoch,
        settled: false,
        run: fn,
        resolve,
        reject,
      };
      this.pending.push(item);
      if (
        this.active &&
        generation === this.generation &&
        epoch === this.epoch &&
        item.priority > this.active.priority
      )
        this.preemptActive();
      this.pump();
    });
  }
  probe(): Promise<MediaProbe> {
    return this.task(async (e, input) => {
      const code = await e.ffprobe(
        [
          "-v",
          "error",
          "-show_streams",
          "-show_format",
          "-of",
          "json",
          "-o",
          "probe.json",
          input,
        ],
        30000,
      );
      // Some single-thread cores leave ffprobe's status at -1 after writing
      // valid JSON. Validate the actual output instead of discarding its tracks.
      if (code !== 0 && code !== -1)
        throw new Error(
          `Embedded tracks could not be inspected (engine status ${code}). The container may be damaged, encrypted, or unsupported by the local engine.`,
        );
      try {
        const data = await e.readFile("probe.json", "utf8");
        const parsed = JSON.parse(data as string);
        if (!Array.isArray(parsed.streams) || !parsed.streams.length)
          throw new Error("No readable streams were found in this file.");
        const video = parsed.streams?.find(
          (s: any) => s.codec_type === "video" && !s.disposition?.attached_pic,
        );
        return {
          width: video?.width || 0,
          height: video?.height || 0,
          duration: Number(parsed.format?.duration) || 0,
          tracks: (parsed.streams || [])
            .filter((s: any) => ["audio", "subtitle"].includes(s.codec_type))
            .map((s: any) => ({
              index: s.index,
              type: s.codec_type,
              codec: s.codec_name || "unknown",
              language: s.tags?.language || "",
              title: s.tags?.title || "",
              default: !!s.disposition?.default,
              supported:
                s.codec_type === "audio"
                  ? !["unknown", "none"].includes(s.codec_name || "unknown")
                  : textCodecs.has(s.codec_name),
            })),
        };
      } finally {
        await e.deleteFile("probe.json").catch(() => {});
      }
    });
  }
  subtitles(track: EmbeddedTrack): Promise<Cue[]> {
    const existing = this.pendingSubtitles.get(track.index);
    if (existing) return existing;
    const promise = this.extractSubtitles(track).finally(() => {
      if (this.pendingSubtitles.get(track.index) === promise)
        this.pendingSubtitles.delete(track.index);
    });
    this.pendingSubtitles.set(track.index, promise);
    return promise;
  }
  private extractSubtitles(track: EmbeddedTrack): Promise<Cue[]> {
    if (!track.supported)
      return Promise.reject(
        new Error(
          "This is an image-based or unsupported subtitle track. Use an external SRT/VTT file for this track.",
        ),
      );
    if (this.subtitleCache.has(track.index))
      return Promise.resolve(this.subtitleCache.get(track.index)!);
    return this.task(async (e, input) => {
      try {
        const code = await e.exec(
          [
            "-v",
            "error",
            "-i",
            input,
            "-map",
            `0:${track.index}`,
            "-vn",
            "-an",
            "-c:s",
            "webvtt",
            "-f",
            "webvtt",
            "-y",
            "subtitles.vtt",
          ],
          300000,
        );
        if (code !== 0)
          throw new Error(
            "This subtitle track could not be extracted. It may use unsupported encoding or compression.",
          );
        const data = await e.readFile("subtitles.vtt");
        if (typeof data === "string" || data.byteLength > 10 * 1024 * 1024)
          throw new Error("The subtitle track is too large to render safely.");
        const cues = parseSubtitles(new TextDecoder().decode(data), "vtt");
        this.subtitleCache.set(track.index, cues);
        while (this.subtitleCache.size > 3)
          this.subtitleCache.delete(this.subtitleCache.keys().next().value!);
        return cues;
      } finally {
        await e.deleteFile("subtitles.vtt").catch(() => {});
      }
    });
  }
  /** Extract only the cues overlapping one time window. Input seeking keeps a
   * long movie from being scanned from start to finish before subtitles appear. */
  subtitlesWindow(
    track: EmbeddedTrack,
    start: number,
    seconds: number,
    priority: TrackTaskPriority = "interactive",
  ): Promise<Cue[]> {
    if (!track.supported)
      return Promise.reject(
        new Error(
          "This is an image-based or unsupported subtitle track. Use an external SRT/VTT file for this track.",
        ),
      );
    const key = `${track.index}:${start}:${seconds}`;
    const existing = this.subtitleWindowCache.get(key);
    if (existing) return existing;
    let promise: Promise<Cue[]>;
    promise = this.extractSubtitlesWindow(track, start, seconds, priority).catch(
      (error: unknown) => {
        if (this.subtitleWindowCache.get(key) === promise)
          this.subtitleWindowCache.delete(key);
        throw error;
      },
    );
    this.subtitleWindowCache.set(key, promise);
    return promise;
  }
  private extractSubtitlesWindow(
    track: EmbeddedTrack,
    start: number,
    seconds: number,
    priority: TrackTaskPriority,
  ): Promise<Cue[]> {
    const overlap = this.subtitleWindowOverlapSeconds;
    const rangeStart = Math.max(0, start - overlap);
    const rangeEnd = start + seconds + overlap;
    const end = start + seconds;
    return this.task(async (e, input) => {
      try {
        const code = await e.exec(
          [
            "-v",
            "error",
            "-ss",
            String(rangeStart),
            "-copyts",
            "-i",
            input,
            "-to",
            String(rangeEnd),
            "-map",
            `0:${track.index}`,
            "-vn",
            "-an",
            "-c:s",
            "webvtt",
            "-f",
            "webvtt",
            "-y",
            "subtitles.vtt",
          ],
          300000,
        );
        if (code !== 0)
          throw new Error(
            "This subtitle track could not be extracted. It may use unsupported encoding or compression.",
          );
        const data = await e.readFile("subtitles.vtt");
        if (typeof data === "string" || data.byteLength > 10 * 1024 * 1024)
          throw new Error("The subtitle track is too large to render safely.");
        const text = new TextDecoder().decode(data);
        if (!text.includes("-->")) return [];
        return parseSubtitles(text, "vtt").filter(
          (cue) => cue.end > start && cue.start < end,
        );
      } finally {
        await e.deleteFile("subtitles.vtt").catch(() => {});
      }
    }, priority);
  }
  /** Small windows bound output memory independently of the movie's size.
   * Short local windows use PCM (no slow encoder); 120-second shared windows
   * remain compact stereo AAC. */
  audioSegment(
    track: EmbeddedTrack,
    start: number,
    seconds = this.audioWindowSeconds,
    priority: TrackTaskPriority = "playback",
  ): Promise<Blob> {
    const key = `${track.index}:${start}:${seconds}`;
    const existing = this.audioCache.get(key);
    if (existing) {
      this.audioCache.delete(key);
      this.audioCache.set(key, existing);
      return existing;
    }
    let promise: Promise<Blob>;
    promise = this.extractAudio(track, start, seconds, priority).catch(
      (error: unknown) => {
        if (this.audioCache.get(key) === promise) this.audioCache.delete(key);
        throw error;
      },
    );
    this.audioCache.set(key, promise);
    while (this.audioCache.size > 3)
      this.audioCache.delete(this.audioCache.keys().next().value!);
    return promise;
  }
  private extractAudio(
    track: EmbeddedTrack,
    start: number,
    seconds: number,
    priority: TrackTaskPriority,
  ): Promise<Blob> {
    const length = Math.min(120, seconds);
    const pcm = length <= this.audioWindowSeconds;
    const output = pcm ? "audio.wav" : "audio.m4a";
    return this.task(async (e, input) => {
      try {
        const code = await e.exec(
          [
            "-v",
            "error",
            "-ss",
            String(Math.max(0, start)),
            "-i",
            input,
            "-t",
            String(length),
            "-map",
            `0:${track.index}`,
            "-vn",
            "-sn",
            "-dn",
            ...(pcm
              ? ["-c:a", "pcm_s16le", "-ar", "48000"]
              : ["-c:a", "aac", "-b:a", "160k", "-aac_coder", "fast"]),
            "-ac",
            "2",
            ...(pcm ? [] : ["-movflags", "+faststart"]),
            "-y",
            output,
          ],
          120000,
        );
        if (code !== 0)
          throw new Error(
            "This audio codec could not be decoded by the local engine. Original browser audio has been restored.",
          );
        const data = await e.readFile(output);
        if (typeof data === "string" || data.byteLength > 8 * 1024 * 1024)
          throw new Error("The audio window exceeded its memory budget.");
        return new Blob([new Uint8Array(data)], {
          type: pcm ? "audio/wav" : "audio/mp4",
        });
      } finally {
        await e.deleteFile(output).catch(() => {});
      }
    }, priority);
  }
}
