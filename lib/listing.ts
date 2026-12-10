import { GEMINI_CAREFUL_MODEL, geminiConfigured, generateGeminiJson } from "./ai";
import type { Channel } from "./fees";

/**
 * One garment record → listing copy for each channel.
 *
 * The channels want genuinely different things. eBay is a search engine: buyers
 * type "carhartt detroit jacket XL brown" and the title is the entire ranking
 * signal. Depop is a feed: buyers scroll, and copy that reads like an eBay title
 * looks like a bot. Same garment, same facts, two different voices — which is
 * why this generates both from one record rather than reusing one string.
 */

export const LISTABLE: Channel[] = [
  "ebay",
  "depop",
  "mercari",
  "vinted",
  "grailed",
  "poshmark",
  "facebook",
  "vestiaire",
  "therealreal",
];

export const CHANNEL_BRIEF: Record<
  "ebay" | "depop" | "vinted" | "grailed" | "poshmark" | "facebook" | "therealreal",
  string
> = {
  poshmark:
    "Warm and personal, the way Poshmark's own sellers write. Styling suggestions land well here and so does saying why you loved it. Measurements still matter — Poshmark buyers ask for them constantly, so putting them in saves a conversation.",
  facebook:
    "Local and plain-spoken. Most Marketplace buyers are nearby and skimming on a phone, so lead with what it is, the size and the condition in the first line. No hashtags, no marketplace slang. Mention if you'd meet up.",
  therealreal:
    "Written for an authenticator, not a buyer. The RealReal writes its own copy — this is the intake description, so it should read like a condition report: brand, exact model or line if known, material, measurements, and every flaw stated plainly. Understating wear here gets an item rejected on arrival.",
  ebay: "Keyword-dense and literal. Buyers arrive by search, so the title carries brand, garment, size, colour, and any collectible detail. No slang, no personality.",
  depop: "Conversational and scroll-stopping. Buyers browse a feed, so lead with the vibe and the fit. Lowercase is normal. Never sound like a catalogue.",
  vinted: "Plain and practical. A clear product name and a straight description of what arrives. Vinted buyers are bargain-minded and read carefully — measurements and honest wear notes matter more than atmosphere.",
  grailed: "Written for people who know the piece. Name the era, the model, the fabric if it is notable. Measurements are expected, not optional. Never oversell — this audience punishes hype and rewards accuracy.",
};

export type ListingDraft = {
  ebay: { title: string; description: string; category: string; specifics: Record<string, string> };
  depop: { title: string; description: string; tags: string[] };
  poshmark: { title: string; description: string };
  facebook: { title: string; description: string };
  vinted: { title: string; description: string };
  grailed: { title: string; description: string };
  price: { low: number; suggested: number; high: number; reasoning: string };
};

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ebay", "depop", "poshmark", "facebook", "vinted", "grailed", "price"],
  properties: {
    ebay: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description", "category", "specifics"],
      properties: {
        title: {
          type: "string",
          description:
            "Maximum 80 characters — eBay truncates past that. Front-load brand and garment type; include size and colour if they fit. No ALL CAPS, no punctuation padding.",
        },
        description: {
          type: "string",
          description:
            "Plain paragraphs. Condition and every flaw stated explicitly — undisclosed flaws cause returns. Include measurements as placeholders like [chest: __] for the seller to fill.",
        },
        category: { type: "string", description: "The eBay category path you'd expect, e.g. 'Clothing > Men > Coats & Jackets'." },
        specifics: {
          type: "object",
          additionalProperties: false,
          required: ["Brand", "Size", "Colour", "Material", "Type", "Department"],
          properties: {
            Brand: { type: "string" },
            Size: { type: "string" },
            Colour: { type: "string" },
            Material: { type: "string" },
            Type: { type: "string" },
            Department: { type: "string", description: "Men, Women, Unisex, or Kids — say Unisex if genuinely unclear." },
          },
        },
      },
    },
    depop: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description", "tags"],
      properties: {
        title: { type: "string", description: "Short and human. How a seller would caption it, not how a catalogue would name it." },
        description: {
          type: "string",
          description:
            "Under 900 characters. Conversational. Still state condition and every flaw honestly — Depop buyers leave reviews.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Exactly 5, lowercase, no # symbol. What a buyer would actually search on Depop — brands, styles, eras.",
        },
      },
    },
    poshmark: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description"],
      properties: {
        title: { type: "string", description: "Maximum 80 characters. Brand, style, garment type, color, and size." },
        description: {
          type: "string",
          description:
            "Warm and personal with styling notes, clear condition, every flaw disclosed, and measurement placeholders like [pit to pit: __].",
        },
      },
    },
    facebook: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description"],
      properties: {
        title: { type: "string", description: "Short, plain-spoken local title (brand, garment, size)." },
        description: {
          type: "string",
          description:
            "Plain-spoken, mobile-friendly, no hashtags. Lead with item, size, and condition; state every flaw clearly.",
        },
      },
    },
    vinted: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description"],
      properties: {
        title: { type: "string", description: "Maximum 80 characters. A clear product name — brand, item, size." },
        description: {
          type: "string",
          description:
            "Under 900 characters. What arrives: condition, every flaw, fit notes. Plain, no slang, no hype.",
        },
      },
    },
    grailed: {
      type: "object",
      additionalProperties: false,
      required: ["title", "description"],
      properties: {
        title: { type: "string", description: "Brand, model or era, and garment. Grailed buyers search by specifics." },
        description: {
          type: "string",
          description:
            "Under 900 characters. Era and provenance if known, fabric, fit, and every flaw. Include measurement placeholders like [pit to pit: __] — this audience expects them and will ask otherwise.",
        },
      },
    },
    price: {
      type: "object",
      additionalProperties: false,
      required: ["low", "suggested", "high", "reasoning"],
      properties: {
        low: { type: "number", description: "Price it would move at quickly." },
        suggested: { type: "number", description: "Your recommendation." },
        high: { type: "number", description: "Achievable to the right buyer with patience." },
        reasoning: {
          type: "string",
          description:
            "One or two sentences. Say plainly that this is judgement without sold-comp data, and name what would sharpen it.",
        },
      },
    },
  },
} as const;

const SYSTEM = `You write listings for a secondhand clothing seller.

You are given one garment's record. Produce tailored copy for eBay, Depop, Poshmark, Facebook Marketplace, Vinted, and Grailed, plus a price range.

- Disclose every flaw in every description. A returned item costs the seller far more than a slightly lower price.
- Never invent facts. If the record has no material, don't guess one into the copy — write around it.
- eBay: ${CHANNEL_BRIEF.ebay}
- Depop: ${CHANNEL_BRIEF.depop}
- Poshmark: ${CHANNEL_BRIEF.poshmark}
- Facebook: ${CHANNEL_BRIEF.facebook}
- Vinted: ${CHANNEL_BRIEF.vinted}
- Grailed: ${CHANNEL_BRIEF.grailed}

On price: you have no sold-comp data, only the garment and your own sense of the resale market. Say so in the reasoning rather than implying more confidence than you have. A seller who knows the number is a guess will check it; one who thinks it's data won't.`;

export type ListingItem = {
  title: string;
  brand: string | null;
  category: string;
  size: string | null;
  color: string | null;
  material: string | null;
  condition: string;
  flaws: string[];
  notes: string | null;
};

export async function draftListings(item: ListingItem): Promise<{
  draft: ListingDraft;
  model: string;
  usage: { input: number; output: number };
}> {
  if (!geminiConfigured()) {
    throw new Error("GEMINI_API_KEY isn't set.");
  }

  const facts = [
    `Title: ${item.title}`,
    `Brand: ${item.brand ?? "not identified"}`,
    `Category: ${item.category}`,
    `Size: ${item.size ?? "not identified"}`,
    `Colour: ${item.color ?? "not identified"}`,
    `Material: ${item.material ?? "not identified"}`,
    `Condition: ${item.condition}`,
    `Flaws: ${item.flaws.length ? item.flaws.join("; ") : "none noted"}`,
    item.notes ? `Notes: ${item.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const out = await generateGeminiJson<ListingDraft>({
    model: GEMINI_CAREFUL_MODEL,
    system: SYSTEM,
    parts: [{ text: `${facts}\n\nWrite the listings.` }],
    schema: SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 4096,
    temperature: 0.3,
  });

  return {
    draft: out.data,
    model: out.model,
    usage: out.usage,
  };
}
