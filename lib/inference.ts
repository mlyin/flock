import type { Part } from "@google/genai";
import path from "node:path";
import sharp from "sharp";
import { isHeicImage, normalizeImageUpload } from "./heic";
import {
  GEMINI_CAREFUL_MODEL,
  GEMINI_FAST_MODEL,
  geminiConfigured,
  generateGeminiJson,
} from "./ai";

/**
 * Photo → structured garment record.
 *
 * Two rules this file exists to enforce:
 *   1. The model returns JSON matching a fixed schema, never prose we have to parse.
 *   2. Anything it isn't sure about comes back as a question, not a confident guess.
 *      Brand is the field to be paranoid about — a wrong brand is a wrong price.
 */

/**
 * Two tiers, because most garments are easy and a few are not.
 *
 * Nearly all the cost here is IMAGE tokens, not text: an image costs roughly
 * (width x height) / 750 tokens, so a 2000px photo is about 4,000 tokens and
 * a 1100px one about 1,200. Two photos at full size cost more than the entire
 * prompt, schema and answer combined.
 *
 * So the first pass is a small model on smaller images, which reads a plain
 * garment perfectly well. When it comes back unsure about the fields that
 * actually move money — brand above all — the item is re-read by the big
 * model at full resolution. Easy items cost a fraction; hard ones cost what
 * they always did.
 */
export const MODEL_FAST = GEMINI_FAST_MODEL;
export const MODEL_CAREFUL = GEMINI_CAREFUL_MODEL;

/** Kept as the historical export; callers that just want a label use this. */
export const MODEL = MODEL_CAREFUL;

/**
 * Long-edge pixels. Care-label text is the hardest thing in the frame and the
 * highest-value field, which is why the careful pass stays generous — but
 * sending every photo at that size on every read was paying tag prices for
 * pictures of a jumper on a bed.
 */
const EDGE_FAST = 1100;
const EDGE_CAREFUL = 2000;

export const CLOTHING_CATEGORIES = [
  "Outerwear", "Denim", "Tops", "Knitwear", "Shirts", "Sweats", "Fleece",
  "Trousers", "Dresses", "Activewear", "Footwear", "Accessories",
] as const;

export const GENERAL_CATEGORIES = [
  "Electronics",
  "Beauty & Wellness",
  "Home & Kitchen",
  "Sports & Fitness",
  "Collectibles & Toys",
  "Gaming",
  "Cameras & Audio",
  "Tools & Gear",
  "Furniture",
  "Other",
] as const;

export const CATEGORIES = [
  ...CLOTHING_CATEGORIES,
  ...GENERAL_CATEGORIES,
] as const;

export function isClothingCategory(category?: string | null): boolean {
  return CLOTHING_CATEGORIES.includes(category as (typeof CLOTHING_CATEGORIES)[number]);
}

export const CONDITIONS = ["nwt", "excellent", "good", "fair"] as const;

const CONFIDENCE_FIELDS = ["brand", "category", "size", "color", "material", "condition"] as const;

export type Extraction = {
  title: string;
  brand: string;
  category: (typeof CATEGORIES)[number];
  size: string;
  /**
   * Manufacturer style/model code from the inner tag, ONLY if printed and
   * legible. The catalog join key for StockX and GOAT — a wrong one ships
   * the wrong product to an authenticator, so never inferred.
   */
  style_code: string;
  /** Every size system printed on the tag. Only what's legible — see the schema. */
  sizes: { intl?: string; us?: string; uk?: string; eu?: string; jp?: string; numeric?: string };
  fit: (typeof FITS)[number] | "";
  color: string;
  /**
   * The same colour, snapped to a vocabulary a marketplace dropdown contains.
   * `color` is what a buyer reads ("faded black"); this is what a form matches.
   */
  color_primary: (typeof COLORS)[number];
  swatch: string;
  material: string;
  material_primary: (typeof MATERIALS)[number];
  /** Gates category matching on Grailed and Vinted; empty string for non-clothing items. */
  department: (typeof DEPARTMENTS)[number] | "";
  condition: (typeof CONDITIONS)[number];
  era: string;
  flaws: string[];
  questions: string[];
  notes: string;
  /** Resale market ask price estimate in USD so sellers never start at a blank $0. */
  estimated_price_usd?: number;
  price_low_usd?: number;
  price_high_usd?: number;
  confidence: Record<(typeof CONFIDENCE_FIELDS)[number], number>;
};

/**
 * Fixed vocabularies for the normalised fields.
 *
 * Drawn from the marketplace dropdowns themselves (Vinted's colour and
 * material panels, read live 18 Aug 2026), not invented. A value here is one
 * a form will actually contain; a value outside it is a field left blank.
 */
export const COLORS = [
  "Black", "Grey", "White", "Cream", "Beige", "Brown", "Tan", "Navy", "Blue",
  "Green", "Yellow", "Orange", "Red", "Pink", "Purple", "Silver", "Gold",
  "Khaki", "Burgundy", "Multi",
] as const;

export const MATERIALS = [
  "Cotton", "Polyester", "Wool", "Cashmere", "Linen", "Silk", "Denim",
  "Leather", "Nylon", "Acrylic", "Viscose", "Elastane", "Fleece", "Velvet",
  "Satin", "Suede", "Corduroy", "Plastic", "Metal", "Glass", "Wood",
  "Silicone", "Ceramic", "Other",
] as const;

/** Who the garment is cut for. Gates category matching on Grailed and Vinted. */
export const DEPARTMENTS = ["women", "men", "unisex", "kids"] as const;

/**
 * How the garment is cut, which is a different question from what size it is.
 *
 * An oversized M and a slim M fit differently enough that buyers ask before
 * buying, and "boxy" is the most common word in those messages.
 */
export const FITS = ["slim", "regular", "relaxed", "oversized", "boxy", "cropped", "tailored"] as const;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "title", "brand", "category", "size", "sizes", "fit", "style_code", "color", "color_primary", "swatch",
    "material", "material_primary", "department", "condition", "era", "flaws",
    "questions", "notes", "estimated_price_usd", "price_low_usd", "price_high_usd", "confidence",
  ],
  properties: {
    title: {
      type: "string",
      description:
        "A listing title a reseller would write: brand, exact model/product name, and any defining detail (color, capacity, generation, or size if relevant). No filler words like 'Vintage' unless it genuinely is.",
    },
    brand: {
      type: "string",
      description:
        "ONLY if you can read it on the product, box, tag, label, or unmistakable logo in a photo. Never guess an unlabelled brand. Empty string if no brand is legible.",
    },
    category: { type: "string", enum: [...CATEGORIES] },
    size: {
      type: "string",
      description:
        "Size, dimensions, or capacity printed on the item/box/tag (e.g. 'M', '34x32', '256GB', '14-inch', 'One Size'). Empty string for non-sized general items or when not visible.",
    },
    style_code: {
      type: "string",
      description:
        "Manufacturer model, part, or style code printed on the item, box, or tag — e.g. THERA-01, A2931, FOA404323, CV1738-100. Empty string unless PRINTED AND LEGIBLE in a photo. Never construct or guess one.",
    },
    sizes: {
      type: "object",
      additionalProperties: false,
      required: ["intl", "us", "uk", "eu", "jp", "numeric"],
      description:
        "For clothing/footwear: every size system PRINTED ON THE TAG, empty string if not shown. For non-clothing items (electronics, wellness devices, home goods, etc.), leave all six fields as empty strings.",
      properties: {
        intl: { type: "string", description: "XS, S, M, L, XL, XXL." },
        us: { type: "string", description: "US sizing, e.g. 8, 34x32, 10.5." },
        uk: { type: "string" },
        eu: { type: "string", description: "European numeric, e.g. 38, 54." },
        jp: { type: "string" },
        numeric: { type: "string", description: "Measurement-style sizing with no system: waist 32, 34x32, bust 36." },
      },
    },
    fit: {
      type: "string",
      enum: [...FITS, ""],
      description:
        "Clothing only: how a garment is cut from its proportions. Always empty string for non-clothing items or when a garment is bagged/folded.",
    },
    color: { type: "string", description: "How a seller would describe it — 'matte white', 'faded black', 'space gray'." },
    color_primary: {
      type: "string",
      enum: [...COLORS],
      description:
        "The single closest colour from the list. This one gets matched against marketplace dropdowns, so it must come from the list even when the real colour sits between two.",
    },
    swatch: { type: "string", description: "Hex code approximating the dominant colour, e.g. #7A5C37." },
    material: {
      type: "string",
      description: "Primary material/build (e.g. 'silicone and matte ABS plastic', 'brushed aluminum', '100% cotton').",
    },
    material_primary: {
      type: "string",
      enum: [...MATERIALS],
      description:
        "The single closest primary material from the list (e.g. Silicone, Plastic, Metal, Cotton). Other only when nothing fits.",
    },
    department: {
      type: "string",
      enum: [...DEPARTMENTS, ""],
      description:
        "Clothing/wearables only: women, men, unisex, or kids. Always empty string for non-clothing general goods (electronics, wellness devices, home/kitchen, tools, furniture, collectibles).",
    },
    condition: {
      type: "string",
      enum: [...CONDITIONS],
      description:
        "nwt = brand new / sealed / tags attached. excellent = open-box or like-new with no visible wear. good = light normal wear, fully functional, no significant damage. fair = obvious flaws, scuffs, or missing parts that must be disclosed.",
    },
    era: { type: "string", description: "Release year, generation, or vintage era if clearly identifiable. Empty string otherwise." },
    flaws: {
      type: "array",
      items: { type: "string" },
      description:
        "Every visible defect, scratch, dent, stain, or missing component: 'light scuff on left temple', not 'some wear'. Empty array if genuinely clean.",
    },
    questions: {
      type: "array",
      items: { type: "string" },
      description:
        "Practical questions the seller should verify in person (e.g. working/power-on status, whether charger/box/accessories are included for electronics/wellness gear, or missing brand/size for clothing). Never ask clothing questions about non-clothing items.",
    },
    notes: {
      type: "string",
      description: "Included accessories, original box/packaging, key specs/features visible in the photos, or anything that affects resale value.",
    },
    estimated_price_usd: {
      type: "number",
      description:
        "Realistic US secondhand resale asking price in whole USD (eBay / Facebook Marketplace / Mercari market value) accounting for brand, model, included accessories, and condition. Always provide your best realistic integer estimate.",
    },
    price_low_usd: {
      type: "number",
      description: "Conservative quick-sale resale price in whole USD (<= estimated_price_usd).",
    },
    price_high_usd: {
      type: "number",
      description: "Upper-end resale asking price in whole USD (>= estimated_price_usd).",
    },
    confidence: {
      type: "object",
      additionalProperties: false,
      required: [...CONFIDENCE_FIELDS],
      properties: Object.fromEntries(
        CONFIDENCE_FIELDS.map((f) => [f, { type: "number", description: `0 to 1 — how sure you are of ${f}.` }])
      ),
    },
  },
} as const;

const SYSTEM = `You identify secondhand items of ANY kind from photographs so they can be resold on marketplaces like eBay, Facebook Marketplace, Mercari, Depop, and Poshmark.

You may be looking at electronics, beauty & wellness devices (e.g. Therabody TheraFace Mask, Dyson, LED masks, massage guns), home & kitchen appliances, sports & fitness gear, gaming consoles, cameras/audio, collectibles, furniture, OR clothing and footwear.

Be accurate rather than complete. An empty field the seller fills in themselves costs them ten seconds; a wrong brand, wrong model, or missed flaw costs them a return or a listing priced at half what it's worth.

- Brand and model name come from the product, box, label, or unmistakable logo you can actually see. Never invent a brand or model number.
- Pick the right general category (Electronics, Beauty & Wellness, Home & Kitchen, Sports & Fitness, Cameras & Audio, Gaming, Collectibles & Toys, Tools & Gear, Furniture) for non-clothing items — NEVER force a non-clothing item into Accessories or Outerwear.
- For non-clothing items: leave clothing-only fields (fit, department, sizes) empty, list visible accessories/packaging (charger, stand, box, manual) in notes, and only ask practical questions (working condition, included charger/accessories) — never ask for garment size or fit.
- For clothing/footwear: read EVERY size printed on the tag (e.g. "XL / US 42 / EU 54") and note flaws clearly.
- Report every visible scratch, dent, stain, or wear mark honestly.
- Score your confidence honestly. Anything critical you scored below 0.7 becomes a brief question for the seller.`;

const MEDIA: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/webp",
};

export class UnsupportedPhotoError extends Error {}

async function encode(image: GarmentPhoto, maxEdge: number) {
  const ext = path.extname(image.name).toLowerCase();
  let sourceBytes = image.data;
  if (isHeicImage(image.data, undefined, image.name)) {
    const converted = await normalizeImageUpload(image.data, "image/heic", image.name);
    sourceBytes = converted.data;
  } else if (ext && !MEDIA[ext]) {
    throw new UnsupportedPhotoError(`${image.name} isn't an image type the model reads (${ext}).`);
  }

  // Resize before encoding: keeps us inside the request size limit and stops a
  // 12-megapixel phone photo costing more tokens than the answer is worth.
  const buffer = await sharp(sourceBytes)
    .rotate() // honour EXIF orientation — phone photos are frequently sideways otherwise
    .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();

  return buffer.toString("base64");
}

export type InferenceResult = {
  extraction: Extraction;
  model: string;
  raw: string;
  usage: { input: number; output: number };
};

export type GarmentPhoto = { name: string; data: Buffer };

/**
 * Fields worth paying more to get right.
 *
 * A wrong brand is a wrong price, and a missed size is a return. Everything
 * else the seller can correct in ten seconds on the review screen, so a low
 * score there is not worth a second call.
 */
const CRITICAL = ["brand", "size", "condition"] as const;
const ESCALATE_BELOW = 0.7;

function needsCarefulRead(x: Extraction): string | null {
  const fieldsToCheck: readonly (typeof CRITICAL)[number][] = isClothingCategory(x.category)
    ? CRITICAL
    : (["brand", "condition"] as const);
  for (const field of fieldsToCheck) {
    const score = x.confidence?.[field];
    if (typeof score === "number" && score < ESCALATE_BELOW) {
      return `${field} scored ${score.toFixed(2)}`;
    }
  }
  // A tag/product was photographed and no brand came out of it — exactly the case
  // the stronger model at full resolution exists for.
  if (!x.brand) return "no brand read";
  return null;
}

async function readOnce(
  photos: GarmentPhoto[],
  model: string,
  maxEdge: number
): Promise<InferenceResult> {
  const parts: Part[] = [];
  for (const photo of photos) {
    parts.push({ text: `Photo: ${photo.name}` });
    parts.push({
      inlineData: { mimeType: "image/jpeg", data: await encode(photo, maxEdge) },
    });
  }
  parts.push({
    text: "Identify this item for resale (could be electronics, wellness/beauty gear, home goods, collectibles, or clothing). Leave inapplicable fields empty rather than guessing, and turn real uncertainties into short questions.",
  });

  const out = await generateGeminiJson<Extraction>({
    model,
    system: SYSTEM,
    parts,
    schema: SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 4096,
    temperature: 0.1,
  });

  return {
    extraction: out.data,
    model: out.model,
    raw: out.raw,
    usage: out.usage,
  };
}

/**
 * Read a garment from its photos, cheaply when that's enough.
 *
 * Pass one is Gemini Flash on smaller images. If it comes back confident about
 * brand, size and condition, that's the answer. If it doesn't, the same photos
 * go to the stronger Gemini model at full resolution — the case where the extra
 * cost buys something, rather than paying it on every jumper photographed on a bed.
 */
export async function identifyGarment(photos: GarmentPhoto[]): Promise<InferenceResult> {
  if (!geminiConfigured()) {
    throw new Error(
      "GEMINI_API_KEY isn't set. Put it in .env.local at the project root and restart the dev server."
    );
  }
  if (photos.length === 0) throw new Error("No photos to look at.");

  const fast = await readOnce(photos, MODEL_FAST, EDGE_FAST);

  // FLOCK_INFERENCE_TIER=fast pins everything to the cheap model, however
  // unsure it is. Worth having as a switch rather than a code change: it caps
  // the bill at a known number per garment, and the cost of being wrong is a
  // field the seller corrects on the review screen, not a bad listing — every
  // uncertain field already comes back as a question.
  if (process.env.FLOCK_INFERENCE_TIER === "fast") return fast;

  const reason = needsCarefulRead(fast.extraction);
  if (!reason) return fast;

  const careful = await readOnce(photos, MODEL_CAREFUL, EDGE_CAREFUL);
  return {
    ...careful,
    // Both reads are billed, so report both — a token count that hides half
    // the spend is worse than no token count.
    usage: {
      input: fast.usage.input + careful.usage.input,
      output: fast.usage.output + careful.usage.output,
    },
    raw: careful.raw,
  };
}

