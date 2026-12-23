const DEFAULT_BASE_URL = "https://api.mixfont.com/v1";
const DEFAULT_WAIT_INTERVAL_MS = 5_000;
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1_000;

export type GenerationStatus =
  | "preparing"
  | "queued"
  | "running"
  | "succeeded"
  | "cancelled"
  | "failed";

export type GenerationInputType = "text" | "image";
export type GenerationResultGlyphSet =
  | "standard"
  | "extended"
  | "vietnamese"
  | "cyrillic"
  | "chinese-demo"
  | "chinese-simplified"
  | "japanese-demo"
  | "japanese"
  | "korean-demo"
  | "korean";
export type GenerationGlyphSet =
  | GenerationResultGlyphSet
  | "english"
  | "latin"
  | "chinese-sample"
  | "japanese-sample"
  | "korean-sample";
export type GenerationFontType = "static" | "variable" | "chromatic";
export type GenerationQuality = "default" | "high";

export type Generation = {
  id: string;
  name: string;
  ttfUrl: string | null;
  status: GenerationStatus;
  inputType: GenerationInputType;
  glyphSet: GenerationResultGlyphSet;
  fontType?: GenerationFontType;
  quality?: GenerationQuality;
  creditsCharged?: number;
  progressPercent: number;
  pollUrl?: string;
  error?: string;
  createdAt: string;
};

export type CreateSvgOptions = {
  prompt: string;
  quality?: "medium" | "high";
  aspectRatio?: "auto" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3" | "16:9" | "9:16";
  referenceImages?: readonly string[];
};

export type SvgGeneration = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  width: number;
  height: number;
  creditsCharged: number;
  progressPercent: number;
  createdAt: string;
  pollUrl: string;
  svgUrl: string | null;
  error?: string;
};

type ApiSvg = Pick<SvgGeneration, "id" | "status" | "width" | "height" | "error"> & {
  credits_charged: number;
  progress_percent: number;
  created_at: string;
  poll_url: string;
  svg_url: string | null;
};

type CreateGenerationBase = {
  glyphSet?: GenerationGlyphSet | "basic";
  fontType?: GenerationFontType;
  quality?: GenerationQuality;
};

export type CreateGenerationOptions =
  | (CreateGenerationBase & {
      prompt: string;
      imageUrl?: never;
    })
  | (CreateGenerationBase & {
      imageUrl: string;
      prompt?: never;
    });

export type WaitForGenerationOptions = {
  intervalMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type MixfontOptions = {
  apiKey: string;
};

type ApiGeneration = {
  id: string;
  name: string;
  ttf_url: string | null;
  status: GenerationStatus;
  input_type: GenerationInputType;
  glyph_set: GenerationResultGlyphSet;
  font_type?: GenerationFontType;
  quality?: GenerationQuality;
  credits_charged?: number;
  progress_percent: number;
  poll_url?: string;
  error?: string;
  created_at: string;
};

export class MixfontError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class MixfontApiError extends MixfontError {
  readonly body: unknown;
  readonly status: number;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.body = body;
    this.status = status;
  }
}

export class MixfontGenerationError<T = Generation> extends MixfontError {
  readonly generation: T;

  constructor(message: string, generation: T) {
    super(message);
    this.generation = generation;
  }
}

export class MixfontGenerationCancelledError extends MixfontGenerationError {}

export class MixfontTimeoutError<T = Generation> extends MixfontError {
  readonly generation?: T;

  constructor(message: string, generation?: T) {
    super(message);
    this.generation = generation;
  }
}

export class MixfontAbortError extends MixfontError {}

class HttpClient {
  private readonly apiKey: string;
  private readonly fetchImplementation: typeof fetch;

  constructor(options: MixfontOptions) {
    const apiKey = options.apiKey.trim();

    if (!apiKey) {
      throw new MixfontError("A Mixfont API key is required.");
    }

    if (typeof globalThis.fetch !== "function") {
      throw new MixfontError("No fetch implementation is available.");
    }

    this.apiKey = apiKey;
    this.fetchImplementation = globalThis.fetch.bind(globalThis);
  }

  async request<T>(
    path: string,
    init: {
      body?: unknown;
      svg?: boolean;
      method: "GET" | "POST";
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: init.svg ? "image/svg+xml" : "application/json",
      "x-api-key": this.apiKey,
    };

    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await this.fetchImplementation(`${DEFAULT_BASE_URL}${path}`, {
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers,
      method: init.method,
      signal: init.signal,
      redirect: "error",
    });
    if (init.svg && response.ok) return (await response.text()) as T;
    const body = await readJsonBody(response);

    if (!response.ok) {
      throw new MixfontApiError(
        readErrorMessage(body) ?? `Mixfont request failed with status ${response.status}.`,
        response.status,
        body,
      );
    }

    return body as T;
  }
}

abstract class GenerationPoller<T extends Generation | SvgGeneration> {
  constructor(protected readonly client: HttpClient) {}

  protected abstract readonly failureMessage: string;
  abstract get(id: string): Promise<T>;

  async wait(
    id: string,
    options: WaitForGenerationOptions = {},
  ): Promise<T> {
    const intervalMs = normalizePositiveNumber(
      options.intervalMs,
      DEFAULT_WAIT_INTERVAL_MS,
    );
    const timeoutMs = normalizePositiveNumber(
      options.timeoutMs,
      DEFAULT_WAIT_TIMEOUT_MS,
    );
    const startedAt = Date.now();
    let lastGeneration: T | undefined;

    while (Date.now() - startedAt <= timeoutMs) {
      throwIfAborted(options.signal);

      lastGeneration = await this.get(id);

      if (lastGeneration.status === "succeeded") {
        return lastGeneration;
      }

      if (lastGeneration.status === "failed") {
        throw new MixfontGenerationError(
          lastGeneration.error ?? this.failureMessage,
          lastGeneration,
        );
      }

      if (lastGeneration.status === "cancelled" && "ttfUrl" in lastGeneration) {
        throw new MixfontGenerationCancelledError(
          "Font generation was cancelled.",
          lastGeneration,
        );
      }

      const elapsedMs = Date.now() - startedAt;
      const remainingMs = timeoutMs - elapsedMs;

      if (remainingMs <= 0) {
        break;
      }

      await sleep(Math.min(intervalMs, remainingMs), options.signal);
    }

    throw new MixfontTimeoutError(
      `Timed out waiting for Mixfont generation ${id}.`,
      lastGeneration,
    );
  }
}

export class GenerationsClient extends GenerationPoller<Generation> {
  protected readonly failureMessage = "Font generation failed.";

  async create(options: CreateGenerationOptions): Promise<Generation> {
    const hasPrompt = hasText(options.prompt);
    const hasImageUrl = hasText(options.imageUrl);

    if (hasPrompt === hasImageUrl) {
      throw new MixfontError("Provide exactly one of prompt or imageUrl.");
    }

    const body = {
      ...(hasPrompt ? { prompt: options.prompt } : { image_url: options.imageUrl }),
      ...(options.glyphSet ? { glyph_set: options.glyphSet } : {}),
      font_type: options.fontType,
      quality: options.quality,
    };
    const path = hasPrompt ? "/font-generations/text" : "/font-generations/image";
    const generation = await this.client.request<ApiGeneration>(path, {
      body,
      method: "POST",
    });

    return toGeneration(generation);
  }

  async get(id: string): Promise<Generation> {
    const generationId = normalizeGenerationId(id);
    const generation = await this.client.request<ApiGeneration>(
      `/font-generations/${encodeURIComponent(generationId)}`,
      {
        method: "GET",
      },
    );

    return toGeneration(generation);
  }
}

const toSvg = (job: ApiSvg): SvgGeneration => ({
  id: job.id,
  status: job.status,
  width: job.width,
  height: job.height,
  creditsCharged: job.credits_charged,
  progressPercent: job.progress_percent,
  createdAt: job.created_at,
  pollUrl: job.poll_url,
  svgUrl: job.svg_url,
  ...(hasText(job.error) ? { error: job.error } : {}),
});

export class SvgClient extends GenerationPoller<SvgGeneration> {
  protected readonly failureMessage = "SVG generation failed.";

  async create(options: CreateSvgOptions): Promise<SvgGeneration> {
    if (!hasText(options.prompt)) throw new MixfontError("An SVG prompt is required.");
    return toSvg(await this.client.request<ApiSvg>("/svg", {
      method: "POST",
      body: {
        prompt: options.prompt,
        quality: options.quality,
        aspect_ratio: options.aspectRatio,
        reference_images: options.referenceImages,
      },
    }));
  }

  async get(id: string): Promise<SvgGeneration> {
    const path = `/svg/${encodeURIComponent(normalizeGenerationId(id))}`;
    return toSvg(await this.client.request<ApiSvg>(path, { method: "GET" }));
  }

  async download(id: string): Promise<string> {
    const path = `/svg/${encodeURIComponent(normalizeGenerationId(id))}/download`;
    return this.client.request<string>(path, { method: "GET", svg: true });
  }
}

export class Mixfont {
  readonly generations: GenerationsClient;
  readonly svg: SvgClient;

  constructor(options: MixfontOptions) {
    const client = new HttpClient(options);
    this.generations = new GenerationsClient(client);
    this.svg = new SvgClient(client);
  }
}

const hasText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const normalizeGenerationId = (id: string) => {
  const generationId = id.trim();

  if (!generationId) {
    throw new MixfontError("A Mixfont generation id is required.");
  }

  return generationId;
};

const normalizePositiveNumber = (
  value: number | undefined,
  fallback: number,
) => {
  if (value === undefined) {
    return fallback;
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new MixfontError("Wait interval and timeout values must be positive numbers.");
  }

  return value;
};

const readJsonBody = async (response: Response): Promise<unknown> => {
  const text = await response.text();

  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
};

const readErrorMessage = (body: unknown) => {
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }

  const error = (body as { error?: unknown }).error;

  return typeof error === "string" && error.trim() ? error : null;
};

const toGeneration = (generation: ApiGeneration): Generation => ({
  id: generation.id,
  name: generation.name,
  ttfUrl: generation.ttf_url,
  status: generation.status,
  inputType: generation.input_type,
  glyphSet: generation.glyph_set,
  ...(generation.font_type === undefined ? {} : { fontType: generation.font_type }),
  ...(generation.quality === undefined ? {} : { quality: generation.quality }),
  ...(generation.credits_charged === undefined ? {} : { creditsCharged: generation.credits_charged }),
  progressPercent: generation.progress_percent,
  ...(generation.poll_url === undefined ? {} : { pollUrl: generation.poll_url }),
  ...(hasText(generation.error) ? { error: generation.error } : {}),
  createdAt: generation.created_at,
});

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) {
    throw new MixfontAbortError("Mixfont wait was aborted.");
  }
};

const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    throwIfAborted(signal);

    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timeout);
      reject(new MixfontAbortError("Mixfont wait was aborted."));
    };

    signal?.addEventListener("abort", abort, { once: true });
  });

export default Mixfont;
