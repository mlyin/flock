import type { Channel } from "./fees";
import { GENERAL_CATEGORIES, isClothingCategory } from "./inference";
import { VAULT_CHANNEL_SHORT, formatMarketplaceNames } from "./vault";

/**
 * Pure, deterministic item-aware marketplace recommender.
 *
 * Given what Gemini identified from the seller's photos (brand, category,
 * condition, department, material, estimated ask price), recommends the
 * highest-converting marketplaces to enable/create accounts on — routing
 * general goods (electronics, wellness/beauty like Therabody, home, gear,
 * collectibles) directly to eBay + Facebook Marketplace (plus Mercari) and
 * routing clothing/sneakers/luxury to their best-fit platforms.
 */

export type GarmentRecommendInput = {
  title?: string | null;
  brand?: string | null;
  category?: string | null;
  condition?: string | null;
  department?: string | null;
  material?: string | null;
  estimatedPrice?: number | null;
  styleCode?: string | null;
};

export type RecommendationTier =
  | "general_goods"
  | "luxury"
  | "sneakers_hype"
  | "streetwear_vintage"
  | "womens_contemporary"
  | "everyday";

export type GarmentChannelRecommendation = {
  tier: RecommendationTier;
  /** Ordered list of best-fit marketplaces (highest priority first). */
  recommended: Channel[];
  /** Self-listable subset (excludes consignment-only like The RealReal). */
  listableRecommended: Channel[];
  /** Short human explanation for each recommended marketplace. */
  reasons: Partial<Record<Channel, string>>;
  /** Single crisp sentence summarizing why these platforms fit this item. */
  headline: string;
};

const GENERAL_GOODS_SIGNAL =
  /\b(therabody|theraface|theragun|dyson|airwrap|supersonic|airpods|iphone|ipad|macbook|apple\s*watch|sony|bose|sennheiser|nintendo|playstation|ps5|xbox|steam\s*deck|garmin|oura|whoop|fitbit|peloton|hyperice|normatec|kitchenaid|breville|vitamix|nespresso|ninja|roomba|roborock|sonos|gopro|canon|nikon|fujifilm|leica|dji|lego|pokemon|funko|led\s*mask|face\s*mask|light\s*therapy|massager|skincare|beauty\s*device|hair\s*dryer|curler|straightener|headphones?|earbuds?|speakers?|monitors?|laptops?|tablets?|consoles?|controllers?|cameras?|lenses?|drones?|projectors?|keyboards?|mice|mouse|routers?|appliances?|vacuums?|espresso|coffee\s*maker|blenders?|fryers?|scooters?|bicycles?|bikes?|dumbbells?|kettlebells?|treadmills?|furniture|chairs?|desks?|lamps?|sofas?|tables?|drills?|power\s*tools?|electronics?|gadgets?|wellness)\b/i;

const EXPLICIT_NON_CLOTHING_CATEGORIES = new Set<string>(
  GENERAL_CATEGORIES.filter((c) => c !== "Other")
);

export function isGeneralGoodsItem(input: GarmentRecommendInput): boolean {
  const cat = (input.category ?? "").trim();
  if (EXPLICIT_NON_CLOTHING_CATEGORIES.has(cat)) return true;

  const combined = [input.brand, input.title, input.category, input.material]
    .filter(Boolean)
    .join(" ");
  if (GENERAL_GOODS_SIGNAL.test(combined)) return true;

  // If category is explicitly "Other" (or unset) and has no clothing signals,
  // treat as general goods rather than clothing.
  if (cat === "Other" && !isClothingCategory(cat)) {
    const hasClothingWord =
      /\b(shirt|tee|t-?shirt|hoodie|sweater|jacket|coat|jeans|denim|pants|trousers|dress|skirt|shorts|sneakers?|shoes?|boots?|bag|handbag|purse|hat|cap|beanie|scarf|belt|sunglasses|leggings?|blouse|cardigan|blazer|vest|suit|polo|crewneck|pullover|fleece|parka|puffer|flannel)\b/i.test(
        combined
      );
    if (!hasClothingWord) return true;
  }

  return false;
}

const LUXURY_BRANDS =
  /\b(chanel|gucci|prada|louis\s*vuitton|hermes|hermès|bottega\s*veneta|loewe|saint\s*laurent|ysl|dior|balenciaga|celine|céline|fendi|burberry|moncler|rick\s*owens|the\s*row|maison\s*margiela|margiela|acne\s*studios|miu\s*miu|valentino|givenchy|goyard|cartier|rolex|van\s*cleef|brunello\s*cucinelli|loro\s*piana|thom\s*browne|yohji\s*yamamoto|comme\s*des\s*garcons|issey\s*miyake|dries\s*van\s*noten|lemaire|toteme|khaite)\b/i;

const SNEAKER_HYPE_BRANDS =
  /\b(jordan|air\s*jordan|yeezy|nike|dunk|air\s*max|air\s*force|new\s*balance|salomon|asics|adidas|samba|gazelle|off-?white|travis\s*scott|fear\s*of\s*god|essentials|supreme|bape|a\s*bathing\s*ape|chrome\s*hearts|kith|aime\s*leon\s*dore|palace)\b/i;

const STREETWEAR_VINTAGE_SIGNAL =
  /\b(carhartt|levi'?s|dickies|stussy|stüssy|arc'?teryx|stone\s*island|c\.?p\.?\s*company|kapital|needles|engineered\s*garments|patagonia|north\s*face|oakley|harley\s*davidson|true\s*religion|evisu|bape|supreme|palace|vintage|90s|80s|y2k|selvedge|wide[- ]leg|baggy|carpenter|workwear|distressed|washed\s*black|streetwear|skate|grunge|archival|single\s*stitch)\b/i;

const WOMENS_CONTEMPORARY_BRANDS =
  /\b(lululemon|aritzia|reformation|free\s*people|anthropologie|madewell|alo\s*yoga|\balo\b|vuori|skims|sezan[en]|sézane|ganni|rouje|realisation|réalisation|brandy\s*melville|urban\s*outfitters|zara|abercrombie|everlane|j\.?\s*crew|eileen\s*fisher|theory|vince|rag\s*&\s*bone|coach|tory\s*burch|kate\s*spade|farm\s*rio|house\s*of\s*cb|for\s*love\s*&\s*lemons)\b/i;

const FOOTWEAR_SIGNAL =
  /\b(sneakers?|shoes?|boots?|loafers?|heels?|sandals?|clogs?|runners?|trainers?|footwear|slides?|mules?|dunks?|jordans?|yeezys?)\b/i;
const DEADSTOCK_SIGNAL = /\b(new\s*with\s*tags|nwt|deadstock|\bds\b|bnib|brand\s*new)\b/i;
const BULKY_OR_LOCAL_SIGNAL =
  /\b(coats?|overcoats?|parkas?|puffers?|jackets?|boots?|luggage|duffels?|suitcases?|bags?|furniture|home|gear|heavy|leather\s*jacket)\b/i;

function isMenswear(department?: string | null, text = ""): boolean {
  const d = (department ?? "").toLowerCase();
  if (d.includes("men") && !d.includes("women")) return true;
  return /\b(men'?s|menswear)\b/i.test(text);
}

function isWomenswear(department?: string | null, text = ""): boolean {
  const d = (department ?? "").toLowerCase();
  if (d.includes("women")) return true;
  return /\b(women'?s|womenswear|dress(?:es)?|skirts?|blouses?|rompers?|jumpsuits?|leggings?|bras?|heels?)\b/i.test(text);
}

export function recommendChannelsForGarment(
  input: GarmentRecommendInput
): GarmentChannelRecommendation {
  const combined = [
    input.brand,
    input.title,
    input.category,
    input.material,
    input.department,
    input.styleCode,
  ]
    .filter(Boolean)
    .join(" ");

  const price =
    typeof input.estimatedPrice === "number" && Number.isFinite(input.estimatedPrice)
      ? input.estimatedPrice
      : null;

  const isLuxury = LUXURY_BRANDS.test(combined) || (price !== null && price >= 300);
  const isFootwear = FOOTWEAR_SIGNAL.test(combined);
  const isDeadstock = DEADSTOCK_SIGNAL.test(`${input.condition ?? ""} ${input.title ?? ""}`);
  const isSneakerHype = SNEAKER_HYPE_BRANDS.test(combined);
  const isStreetwearVintage = STREETWEAR_VINTAGE_SIGNAL.test(combined);
  const isWomensContemp = WOMENS_CONTEMPORARY_BRANDS.test(combined);
  const isBulky = BULKY_OR_LOCAL_SIGNAL.test(combined);
  const mens = isMenswear(input.department, combined);
  const womens = isWomenswear(input.department, combined);

  const reasons: Partial<Record<Channel, string>> = {};
  const picks: Channel[] = [];
  const add = (ch: Channel, reason: string) => {
    if (!picks.includes(ch)) {
      picks.push(ch);
      reasons[ch] = reason;
    }
  };

  let tier: RecommendationTier = "everyday";

  if (isGeneralGoodsItem(input)) {
    tier = "general_goods";
    add("ebay", "Largest national search audience for electronics, wellness gear & general items");
    add("facebook", "0% local pickup fee — fast cash sales nearby for gadgets, home & wellness");
    add("mercari", "Strong nationwide shipped marketplace for general goods & beauty devices");
  } else if (isLuxury) {
    tier = "luxury";
    if (mens && !womens) {
      add("grailed", "Top buyer pool for men's designer & archival pieces");
      add("vestiaire", "Authenticated luxury resale audience");
      add("ebay", "Authenticity Guarantee & global high-ticket buyers");
      add("therealreal", "Hands-off luxury consignment option");
      add("poshmark", "Strong high-value fashion demand with Posh Authenticate");
    } else {
      add("vestiaire", "Global authenticated luxury fashion audience");
      add("poshmark", "High-converting designer resale with authentication over $500");
      add("ebay", "Deep search demand & Authenticity Guarantee");
      add("therealreal", "Hands-off luxury consignment option");
      add("grailed", "Strong cross-demand for high-fashion & outerwear");
    }
  } else if (isFootwear && isSneakerHype) {
    tier = "sneakers_hype";
    if (isDeadstock) {
      add("stockx", "Instant market bids for new/deadstock sneakers");
    }
    add("ebay", "0%–8% sneaker tiers & Authenticity Guarantee");
    add("grailed", "High-intent streetwear & sneaker collectors");
    add("depop", "0% US seller fee & fast Gen-Z sneaker turnover");
    add("mercari", "Fast offers on everyday sneakers");
  } else if (isStreetwearVintage || (isSneakerHype && !isFootwear)) {
    tier = "streetwear_vintage";
    add("depop", "0% US seller fee & strongest vintage/streetwear feed");
    add("grailed", "High-paying streetwear, workwear & menswear buyers");
    add("ebay", "Highest search volume for specific models & vintage tags");
    add("vinted", "0% seller fee — you keep 100% of the sale");
    if (isBulky) {
      add("facebook", "0% local pickup fee for heavier jackets/boots");
    } else {
      add("mercari", "Quick impulse offers on casual & streetwear");
    }
  } else if (isWomensContemp || (womens && !mens)) {
    tier = "womens_contemporary";
    add("poshmark", "#1 US marketplace for contemporary women's fashion");
    add("depop", "0% US seller fee & strong trend-driven buyers");
    add("mercari", "Fast sell-through on everyday & activewear brands");
    add("vinted", "0% seller fee — great for moving pieces cleanly");
    add("ebay", "Broad search demand across all sizes");
  } else {
    tier = "everyday";
    add("ebay", "Largest search audience for exact models, sizes & brands");
    add("facebook", "0% local pickup fee — fast local cash sales with no shipping hassle");
    add("depop", "0% US seller fee — keep more of every sale");
    add("poshmark", "Strong everyday apparel audience & easy flat-rate shipping");
    add("mercari", "Fast local & shipped offers on everyday items");
  }

  const recommended = picks.slice(0, 5);
  const listableRecommended = recommended.filter((c) => c !== "therealreal");
  const topNames = formatMarketplaceNames(recommended.slice(0, 4));
  const zeroFee = recommended.filter((c) => c === "depop" || c === "vinted");
  const feeBonus =
    zeroFee.length > 0
      ? ` (${zeroFee.map((c) => VAULT_CHANNEL_SHORT[c]).join(" & ")} have 0% seller fees)`
      : "";

  const headlineByTier: Record<RecommendationTier, string> = {
    general_goods: `Best fit for this item: eBay and Facebook Marketplace (plus Mercari) — skips clothing-only apps and gives you national search + 0% local pickup.`,
    luxury: `Designer/high-value piece — ${topNames} give you the strongest authentication trust and top payout.`,
    sneakers_hype: `Sneaker/hype fit — ${topNames} have the highest collector demand and fastest sell-through${feeBonus}.`,
    streetwear_vintage: `Streetwear/vintage fit — ${topNames} convert fastest for this style${feeBonus}.`,
    womens_contemporary: `Contemporary apparel fit — ${topNames} are your highest-converting platforms${feeBonus}.`,
    everyday: `Best fit for this piece: ${topNames}${feeBonus}.`,
  };

  return {
    tier,
    recommended,
    listableRecommended,
    reasons,
    headline: headlineByTier[tier],
  };
}
