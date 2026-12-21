// Text features: tokenizer + TF-IDF + cosine similarity on sparse vectors (Map<term, weight>).
// See docs/ALGORITHM.md §2 for the why.

// Small English + German stopword list (titles here are mostly en/de).
const STOP = new Set(
  `a about above after again against all am an and any are as at be because been before being below between both but by
  can could did do does doing down during each few for from further had has have having he her here hers herself him himself
  his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours
  out over own same she should so some such than that the their theirs them then there these they this those through to too
  under until up very was we were what when where which while who whom why will with you your yours yourself
  new video videos full part official episode ep vs feat ft get got make made one two first best ever really
  der die das den dem des ein eine einer eines einem einen und oder aber als am an auf aus bei bin bis da dann
  dass du er es für hat hier ich ihr im in ist ja mit nach nicht noch nur ob sich sie sind so über um uns vom von
  vor war was wie wir wird zu zum zur auch mal man mehr kann wenn warum gerade schon heute neue neues teil folge
  http https www com watch youtube subscribe patreon instagram twitter discord link links merch sponsor sponsored
  werbung affiliate channel kanal geht unser unsere unserem unseren euch euer eure mein meine dein deine sein seine
  ihre ihren gibt haben habe hast wurde wurden werden kann konnt sollte muss mussen dieser diese dieses jetzt immer
  sehr viel viele alle alles nichts etwas ganz wieder einfach machen mach zeigen zeige mich dich mir dir ihm ihn
  selbst dies diesem diesen bisschen wirklich eigentlich also doch eben halt genau gut gute guten besser beste besten
  erste ersten zweite neu neuen warum wieso weshalb lets let using use how what why`
    .split(/\s+/)
    .map((w) => w.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')),
);

// Description lines that are ads or link dumps, not content.
const NOISE_LINE = /https?:\/\/|\b(sponsor|sponsored|werbung|partner|affiliate|promo ?code|use code|rabatt|discount|patreon|merch|subscribe|abonnier|instagram|twitter|discord|tiktok)\b|%\s*off/i;

export function cleanDescription(text, max = 600) {
  const lines = String(text || '').split(/\n+/).filter((l) => l.trim());
  const noisy = lines.filter((l) => NOISE_LINE.test(l));
  // Brand names from ad lines ("Partner Higgsfield", "NordVPN"): drop other lines that repeat them.
  const brands = new Set(noisy.flatMap((l) => l.match(/\b[A-Z][\w-]{3,}\b/g) || []).filter((w) => !/^(Hier|Here|This|Diese|Mit|With|Partner|Sponsor|Werbung|Link|Code)$/.test(w)));
  return lines
    .filter((l) => !NOISE_LINE.test(l) && ![...brands].some((b) => l.includes(b)))
    .join('\n')
    .slice(0, max);
}

/** Lowercase, strip URLs and accents' combining marks, split into word tokens. */
export function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // é -> e, ü -> u
    .split(/[^\p{L}\p{N}+#]+/u) // keep c++ / c# style tokens
    .filter((t) => t.length >= 2 && t.length <= 30 && !STOP.has(t) && !/^\d+$/.test(t));
}

/**
 * The "document" for a video: which fields, how much weight.
 * Title counts 3x, tags 2x, description (first 600 chars) 1x. Title bigrams add phrases ("machine learning").
 */
export function videoTerms(item) {
  const terms = [];
  const title = tokenize(item.title);
  for (let r = 0; r < 3; r++) terms.push(...title);
  for (let i = 0; i + 1 < title.length; i++) terms.push(`${title[i]}_${title[i + 1]}`);
  for (const tag of item.tags || []) {
    const t = tokenize(tag);
    terms.push(...t, ...t);
  }
  terms.push(...tokenize(cleanDescription(item.description)));
  return terms;
}

/** Document frequencies over a corpus of term lists. */
export function buildIdf(docs) {
  const df = new Map();
  for (const terms of docs) for (const t of new Set(terms)) df.set(t, (df.get(t) || 0) + 1);
  const n = docs.length;
  const idf = new Map();
  for (const [t, f] of df) idf.set(t, Math.log((n + 1) / (f + 1)) + 1);
  // Unknown terms (not in the corpus) get the max idf: they're rare by definition.
  idf.default = Math.log(n + 1) + 1;
  return idf;
}

/** Sublinear TF (1 + log tf) times IDF, L2-normalised. */
export function tfidf(terms, idf) {
  const tf = new Map();
  for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
  const v = new Map();
  for (const [t, f] of tf) v.set(t, (1 + Math.log(f)) * (idf.get(t) ?? idf.default));
  return normalize(v);
}

export function normalize(v) {
  let n = 0;
  for (const w of v.values()) n += w * w;
  n = Math.sqrt(n);
  if (n > 0) for (const [t, w] of v) v.set(t, w / n);
  return v;
}

/** Dot product = cosine similarity when both are L2-normalised. Iterates the smaller map. */
export function dot(a, b) {
  if (a.size > b.size) [a, b] = [b, a];
  let s = 0;
  for (const [t, w] of a) {
    const o = b.get(t);
    if (o) s += w * o;
  }
  return s;
}

/** v += scale * u (in place). */
export function addScaled(v, u, scale) {
  for (const [t, w] of u) v.set(t, (v.get(t) || 0) + scale * w);
  return v;
}

/** Terms contributing most to a·b: used for "why this" explanations. */
export function topShared(a, b, k = 3) {
  const out = [];
  for (const [t, w] of a) {
    const o = b.get(t);
    if (o && w > 0) out.push([t, w * o]);
  }
  return out
    .sort((x, y) => y[1] - x[1])
    .slice(0, k)
    .map(([t]) => t.replace('_', ' '));
}

/** Highest positive-weight terms of a profile: seeds for exploration searches. */
export function topTerms(v, k = 10) {
  return [...v]
    .filter(([, w]) => w > 0)
    .sort((x, y) => y[1] - x[1])
    .slice(0, k)
    .map(([t]) => t);
}
