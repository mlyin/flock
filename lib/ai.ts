import { GoogleGenAI, type Part } from "@google/genai";

/**
 * Shared Gemini Interactions API helper (`@google/genai` >= 3.8.0) used across Flock:
 *   - Photo vision identification (lib/inference.ts)
 *   - Per-channel listing copy (lib/listing.ts)
 *   - Buyer negotiation reply phrasing (lib/negotiate-reply.ts)
 *   - Note tidying (lib/notes.ts)
 *   - SMS detail extraction & factual buyer Q&A (lib/sms-server.ts)
 *
 * Uses the stable v1 Interactions API (`ai.interactions.create`) with
 * `response_format: { type: "text", mime_type: "application/json", schema }`
 * and `store: false` for stateless one-shot structured JSON calls.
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

type SupportedImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/heic"
  | "image/heif"
  | "image/gif";

type InteractionContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: SupportedImageMime };

function partsToInteractionInput(parts: Part[]): InteractionContentBlock[] {
  const blocks: InteractionContentBlock[] = [];
  for (const part of parts) {
    if (typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.inlineData?.data) {
      const mime = (part.inlineData.mimeType || "image/jpeg") as SupportedImageMime;
      blocks.push({ type: "image", data: part.inlineData.data, mime_type: mime });
    }
  }
  return blocks;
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

/** Call the Gemini Interactions API with a strict JSON Schema and return parsed output + token usage. */
export async function generateGeminiJson<T>(
  input: GeminiJsonInput
): Promise<GeminiJsonOutput<T>> {
  const ai = createGeminiClient();

  const interaction = await ai.interactions.create({
    model: input.model,
    system_instruction: input.system,
    input: partsToInteractionInput(input.parts),
    store: false,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: input.schema,
    },
    generation_config: {
      thinking_level: "low",
      max_output_tokens: Math.max(input.maxOutputTokens ?? 4096, 2048),
      temperature: input.temperature ?? 0.2,
    },
  });

  const raw = interaction.output_text?.trim();
  if (!raw) {
    throw new Error(
      `No structured response came back from Gemini (status: ${interaction.status ?? "unknown"}).`
    );
  }

  return {
    data: JSON.parse(raw) as T,
    raw,
    model: interaction.model || input.model,
    usage: {
      input: interaction.usage?.total_input_tokens ?? 0,
      output: interaction.usage?.total_output_tokens ?? 0,
    },
  };
}
