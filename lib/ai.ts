import { GoogleGenAI, type Part } from "@google/genai";

/**
 * Shared Gemini API helper (`@google/genai`) used across Flock:
 *   - Photo vision identification (lib/inference.ts)
 *   - Per-channel listing copy (lib/listing.ts)
 *   - Buyer negotiation reply phrasing (lib/negotiate-reply.ts)
 *   - Note tidying (lib/notes.ts)
 *   - SMS detail extraction & factual buyer Q&A (lib/sms-server.ts)
 *
 * Every call uses `responseMimeType: "application/json"` with
 * `responseJsonSchema` so callers receive schema-validated JSON.
 */

export const GEMINI_FAST_MODEL =
  process.env.GEMINI_FAST_MODEL || process.env.FLOCK_FAST_MODEL || "gemini-3.8-flash";

export const GEMINI_CAREFUL_MODEL =
  process.env.GEMINI_CAREFUL_MODEL || process.env.FLOCK_CAREFUL_MODEL || "gemini-4-hydrogen";

export const GEMINI_COMPUTER_USE_MODEL =
  process.env.GEMINI_COMPUTER_USE_MODEL || GEMINI_FAST_MODEL;

export function geminiApiKey(): string | null {
  const k = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  return k || null;
}

export function geminiConfigured(): boolean {
  return Boolean(geminiApiKey());
}

export function createGeminiClient(): GoogleGenAI {
  const apiKey = geminiApiKey();
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY isn't set. Put it in .env.local (or Vercel Environment Variables) and restart."
    );
  }
  return new GoogleGenAI({ apiKey });
}

export type GeminiJsonInput = {
  model: string;
  system: string;
  parts: Part[];
  schema: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
};

export type GeminiJsonOutput<T> = {
  data: T;
  raw: string;
  model: string;
  usage: { input: number; output: number };
};

/** Call Gemini with a strict JSON Schema and return parsed output + token usage. */
export async function generateGeminiJson<T>(
  input: GeminiJsonInput
): Promise<GeminiJsonOutput<T>> {
  const ai = createGeminiClient();

  const response = await ai.models.generateContent({
    model: input.model,
    contents: [{ role: "user", parts: input.parts }],
    config: {
      systemInstruction: input.system,
      responseMimeType: "application/json",
      responseJsonSchema: input.schema,
      maxOutputTokens: input.maxOutputTokens ?? 4096,
      temperature: input.temperature ?? 0.2,
    },
  });

  const raw = response.text?.trim();
  if (!raw) {
    const finish = response.candidates?.[0]?.finishReason ?? "unknown";
    throw new Error(`No structured response came back from Gemini (finishReason: ${finish}).`);
  }

  return {
    data: JSON.parse(raw) as T,
    raw,
    model: response.modelVersion || input.model,
    usage: {
      input: response.usageMetadata?.promptTokenCount ?? 0,
      output: response.usageMetadata?.candidatesTokenCount ?? 0,
    },
  };
}
