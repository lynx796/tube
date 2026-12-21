"""
Reference implementations for the tube recommender playground.

Each function mirrors one piece of the JavaScript in ../server/reco/. The notebook asks you to
write these yourself first; peek here when stuck, or set USE_SOLUTIONS = True in the notebook to
run everything end to end before you start.
"""
from __future__ import annotations

import json
import math
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, field

import numpy as np

# ─────────────────────────────── 1. text → TF-IDF ───────────────────────────────

_STOP_RAW = """a about above after again against all am an and any are as at be because been before being below
between both but by can could did do does doing down during each few for from further had has have having he her
here hers him his how i if in into is it its just me more most my no nor not now of off on once only or other our
out over own same she should so some such than that the their them then there these they this those through to too
under until up very was we were what when where which while who whom why will with you your new video videos full
part official episode ep vs feat ft get got make made one two first best ever really der die das den dem des ein
eine einer eines einem einen und oder aber als am an auf aus bei bin bis da dann dass du er es für hat hier ich ihr
im in ist ja mit nach nicht noch nur ob sich sie sind so über um uns vom von vor war was wie wir wird zu zum zur auch
mal man mehr kann wenn warum gerade schon heute neue neues teil folge http https www com watch youtube subscribe
patreon werbung affiliate channel kanal geht unser unsere unserem euch mein meine sein seine gibt haben wurde werden"""


def strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


STOPWORDS = {strip_accents(w) for w in _STOP_RAW.split()}
_SPLIT = re.compile(r"[^\w+#]+", re.UNICODE)
_NOISE = re.compile(
    r"https?://|\b(sponsor|sponsored|werbung|partner|affiliate|promo ?code|use code|rabatt|discount|patreon|merch|"
    r"subscribe|abonnier|instagram|twitter|discord|tiktok)\b|%\s*off",
    re.I,
)


def tokenize(text: str | None) -> list[str]:
    """lowercase → strip URLs → strip accents → split → drop stopwords, numbers, 1-char tokens."""
    if not text:
        return []
    text = re.sub(r"https?://\S+", " ", text.lower())
    text = strip_accents(text)
    return [t for t in _SPLIT.split(text) if 2 <= len(t) <= 30 and t not in STOPWORDS and not t.isdigit() and t != "_"]


def clean_description(text: str | None, max_len: int = 600) -> str:
    """Drop ad lines and any other line that repeats a brand named in an ad line."""
    lines = [l for l in (text or "").splitlines() if l.strip()]
    noisy = [l for l in lines if _NOISE.search(l)]
    brands = {w for l in noisy for w in re.findall(r"\b[A-Z][\w-]{3,}\b", l)} - {
        "Hier", "Here", "This", "Diese", "Mit", "With", "Partner", "Sponsor", "Werbung", "Link", "Code"}
    keep = [l for l in lines if not _NOISE.search(l) and not any(b in l for b in brands)]
    return "\n".join(keep)[:max_len]


def video_terms(item: dict) -> list[str]:
    """Title ×3 (+ title bigrams), tags ×2, cleaned description ×1."""
    title = tokenize(item.get("title"))
    terms = title * 3 + [f"{a}_{b}" for a, b in zip(title, title[1:])]
    for tag in item.get("tags") or []:
        terms += tokenize(tag) * 2
    terms += tokenize(clean_description(item.get("description")))
    return terms


def build_idf(docs: list[list[str]]) -> dict[str, float]:
    df = Counter()
    for terms in docs:
        df.update(set(terms))
    n = len(docs)
    idf = {t: math.log((n + 1) / (f + 1)) + 1 for t, f in df.items()}
    idf["__default__"] = math.log(n + 1) + 1  # unseen words are rare by definition
    return idf


def normalize(v: dict[str, float]) -> dict[str, float]:
    n = math.sqrt(sum(w * w for w in v.values()))
    return {t: w / n for t, w in v.items()} if n > 0 else v


def tfidf(terms: list[str], idf: dict[str, float]) -> dict[str, float]:
    tf = Counter(terms)
    return normalize({t: (1 + math.log(f)) * idf.get(t, idf["__default__"]) for t, f in tf.items()})


def dot(a: dict[str, float], b: dict[str, float]) -> float:
    if len(a) > len(b):
        a, b = b, a
    return sum(w * b.get(t, 0.0) for t, w in a.items())


def top_shared(profile: dict, vec: dict, k: int = 3) -> list[str]:
    pairs = [(t, w * vec[t]) for t, w in profile.items() if t in vec and w > 0]
    return [t.replace("_", " ") for t, _ in sorted(pairs, key=lambda p: -p[1])[:k]]


# ─────────────────────────────── 2. moods (rule-based) ───────────────────────────────

LEXICON = {
    "silly": [("funny", 2), ("comedy", 2), ("memes?", 2), ("prank", 2), ("parody", 2), ("satire", 2),
              ("try not to laugh", 3), ("cursed", 1.5), ("bloopers?", 2), ("silly", 2), ("lustig", 2), ("witzig", 2)],
    "essay": [("video essay", 4), ("essay", 2.5), ("analysis", 1.5), ("retrospective", 2), ("documentary", 2),
              ("the rise and fall", 3), ("what happened to", 2), ("history of", 1.5), ("cinema", 1.5),
              ("urbanism", 1.5), ("philosophy", 1.5)],
    "technical": [("tutorial", 2), ("programming", 2), ("coding", 2), ("python", 2), ("rust", 1.5), ("linux", 2),
                  ("kernel", 2), ("compilers?", 2), ("algorithms?", 1.5), ("from scratch", 2), ("docker", 2),
                  ("machine learning", 2), ("programmieren", 2)],
    "learn": [("lectures?", 2.5), ("vorlesung", 3), ("course", 1.5), ("lesson", 2), ("introduction to", 2),
              ("crash course", 2), ("fundamentals", 1.5), ("mathematics", 1.5), ("physics", 1.5), ("explained", 1)],
}
_COMPILED = {m: [(re.compile(rf"(?:^|[^\w]){p}(?=$|[^\w])"), w) for p, w in rules] for m, rules in LEXICON.items()}
MOOD_THRESHOLD = 0.35


def tag_moods(item: dict, defaults=(), override=None) -> dict[str, float]:
    if override:
        return {m: 1.0 for m in override}
    norm = lambda s: strip_accents((s or "").lower())
    fields = [(norm(item.get("title")), 1.0), (norm(" | ".join(item.get("tags") or [])), 0.75),
              (norm(item.get("channel")), 0.75), (norm(clean_description(item.get("description"), 800)), 0.35)]
    score = defaultdict(float)
    for mood, rules in _COMPILED.items():
        for text, fw in fields:
            for rx, w in rules:
                if text and rx.search(text):
                    score[mood] += w * fw
    for m in defaults:
        score[m] += 3
    if item.get("provider") == "eth":
        score["learn"] += 3
    d = item.get("duration") or 0
    if d and d < 15 * 60 and score["silly"]:
        score["silly"] += 0.5
    if 15 * 60 <= d <= 100 * 60 and score["essay"]:
        score["essay"] += 0.5
    if d >= 40 * 60 and score["learn"]:
        score["learn"] += 0.5
    conf = {m: 1 - math.exp(-s / 2) for m, s in score.items()}
    return {m: round(c, 2) for m, c in conf.items() if c >= MOOD_THRESHOLD}


# ─────────────────────────────── 3. profile (Rocchio) ───────────────────────────────

SIGNALS = {
    "seed": dict(profile=1.0, pos=1.0),
    "like": dict(profile=1.0, pos=1.0),
    "complete": dict(profile=0.6, pos=0.6),
    "pick": dict(profile=0.3, pos=0.3),
    "pass": dict(profile=-0.1, neg=0.1),
    "abandon": dict(profile=-0.4, neg=0.4),
    "dislike": dict(profile=-1.0, neg=1.0),
}
HALF_LIFE_DAYS = 120


def decay(age_days: float) -> float:
    return 0.5 ** (age_days / HALF_LIFE_DAYS)


def rocchio_profile(history: list[tuple[dict, str, float]], vec) -> dict[str, float]:
    """history: [(item, signal_type, age_days)], vec: item -> tfidf dict."""
    p: dict[str, float] = defaultdict(float)
    for item, kind, age in history:
        s = SIGNALS[kind]["profile"] * (1.0 if kind == "seed" else decay(age))
        for t, w in vec(item).items():
            p[t] += s * w
    return normalize(dict(p))


# ─────────────────────────────── 4. channel beliefs (Beta + Thompson) ───────────────────────────────

@dataclass
class ChannelBeliefs:
    alpha: dict = field(default_factory=lambda: defaultdict(lambda: 1.0))
    beta: dict = field(default_factory=lambda: defaultdict(lambda: 1.0))
    touched: set = field(default_factory=set)   # channels with at least one signal

    def observe(self, channel: str, kind: str, weight: float = 1.0):
        self.touched.add(channel)
        s = SIGNALS[kind]
        self.alpha[channel] += s.get("pos", 0) * weight
        self.beta[channel] += s.get("neg", 0) * weight

    def seed(self, channel: str, strength: float = 3.0):
        self.touched.add(channel)
        self.alpha[channel] += strength

    def mean(self, channel: str) -> float:
        a, b = self.alpha[channel], self.beta[channel]
        return a / (a + b)

    def known(self, channel: str) -> bool:
        return channel in self.touched

    def sample(self, channel: str, rng: np.random.Generator) -> float:
        return float(rng.beta(self.alpha[channel], self.beta[channel]))


# ─────────────────────────────── 5. features + logistic regression ───────────────────────────────

FEATURES = ["bias", "relevance", "channel", "mood", "freshness", "novelty", "queue", "resume"]
W0 = np.array([0, 2.0, 1.5, 1.0, 0.3, 0.0, 1.5, 0.5])
QUEUE, QUEUE_MIN = FEATURES.index("queue"), 1.0
LR, L2 = 0.1, 0.02


def features(item, *, profile, vec, theta, mood_match, known_channel, in_queue=False, resume=False, age_days=None):
    relevance = dot(profile, vec(item)) if profile else 0.0
    freshness = math.exp(-max(0.0, age_days) / 90) if age_days is not None else 0.3
    return np.array([1.0, relevance, theta - 0.5, mood_match, freshness,
                     0.0 if known_channel else 1.0, float(in_queue), float(resume)])


def sigmoid(z):
    return 1 / (1 + np.exp(-z))


def sgd_step(w: np.ndarray, x: np.ndarray, y: float, s: float = 1.0) -> np.ndarray:
    """One step of logistic regression, L2-regularised towards the prior W0."""
    p = sigmoid(w @ x)
    w = w + LR * s * ((y - p) * x - L2 * (w - W0))
    w = np.clip(w, -5, 5)
    w[QUEUE] = max(w[QUEUE], QUEUE_MIN)
    return w


# ─────────────────────────────── 6. slate: MMR + explore slot ───────────────────────────────

def mmr(cands: list[dict], k: int, sim, chosen=(), lam: float = 1.0, same_channel: float = 2.0) -> list[dict]:
    """cands: [{'item':…, 'score':…}], sim(a_item, b_item) -> similarity."""
    pool, out = list(cands), []
    while pool and len(out) < k:
        def value(c):
            pen = 0.0
            for s in [*chosen, *out]:
                pen = max(pen, lam * sim(c["item"], s["item"]))
                if c["item"].get("channel") and c["item"]["channel"] == s["item"].get("channel"):
                    pen += same_channel
            return c["score"] - pen
        best = max(pool, key=value)
        pool.remove(best)
        out.append(best)
    return out


def build_slate(scored: list[dict], sim, k: int = 3, explore_mode: bool = False) -> list[dict]:
    """scored items carry 'x' (features); novelty is x[5]."""
    ranked = sorted(scored, key=lambda c: -c["score"])[:200]
    if explore_mode:
        return [dict(c, slot="explore") for c in mmr([c for c in ranked if c["x"][5] == 1], k, sim)]
    exploit = [dict(c, slot="exploit") for c in mmr(ranked, k - 1, sim)]
    taken = {id(c["item"]) for c in exploit}
    novel = [c for c in ranked if c["x"][5] == 1 and id(c["item"]) not in taken]
    rest = novel or [c for c in ranked if id(c["item"]) not in taken]
    third = [dict(c, slot="explore" if novel else "exploit") for c in mmr(rest, 1, sim, chosen=exploit)]
    return exploit + third


# ─────────────────────────────── 7. a simulated world + user ───────────────────────────────

TOPICS = {
    "rust": "rust borrow checker ownership cargo crate lifetimes traits async tokio",
    "python": "python pandas numpy decorators asyncio typing pytest django",
    "linux": "linux kernel scheduler systemd filesystem ext4 bash terminal",
    "compilers": "compiler parser lexer llvm codegen register allocation ssa",
    "urbanism": "urbanism city zoning suburbs transit tram walkable housing",
    "film": "film cinema director screenplay cinematography noir criticism",
    "memes": "memes cursed funny prank fails chaos reaction",
    "math": "math topology algebra calculus proof theorem geometry",
    "history": "history empire medieval war rome collapse dynasty",
    "cooking": "cooking recipe bread pasta fermentation knife kitchen",
}
TOPIC_MOOD = {"rust": "technical", "python": "technical", "linux": "technical", "compilers": "technical",
              "urbanism": "essay", "film": "essay", "memes": "silly", "math": "learn", "history": "essay",
              "cooking": "silly"}
MOOD_WORD = {"technical": "tutorial", "essay": "video essay", "silly": "funny", "learn": "lecture"}


def make_world(rng: np.random.Generator, n_channels: int = 40, videos_per_channel: int = 25):
    topics = list(TOPICS)
    channels, videos = [], []
    for c in range(n_channels):
        main = rng.choice(topics)
        side = rng.choice(topics)
        ch = dict(name=f"{main}-channel-{c}", topics=[main, side], quality=float(rng.beta(2, 2)), mood=TOPIC_MOOD[main])
        channels.append(ch)
        for v in range(videos_per_channel):
            topic = main if rng.random() < 0.8 else side
            words = rng.choice(TOPICS[topic].split(), size=3, replace=False)
            mood = TOPIC_MOOD[topic]
            if rng.random() < 0.5:
                words = [*words, MOOD_WORD[mood]]
            duration = float(np.clip(rng.lognormal(np.log({"silly": 400, "essay": 1800, "technical": 1300, "learn": 3600}[mood]), 0.5), 60, 4 * 3600))
            videos.append(dict(key=f"v{c}-{v}", title=" ".join(words).title(), channel=ch["name"], topic=topic,
                               duration=duration, age_days=float(rng.exponential(200)), quality=ch["quality"]))
    return channels, videos


@dataclass
class SimUser:
    """A hidden 'true taste' the recommender has to discover."""
    rng: np.random.Generator
    loves: tuple = ("rust", "compilers", "urbanism")
    likes: tuple = ("linux", "film")
    dislikes: tuple = ("memes", "cooking")
    quality_weight: float = 1.5
    freshness_weight: float = 0.5
    fatigue: float = 0.3          # each of the last 10 watched videos on the same topic costs this much
    recent: list = field(default_factory=list)

    def utility(self, v: dict) -> float:
        t = v["topic"]
        u = 2.0 if t in self.loves else 0.8 if t in self.likes else -1.5 if t in self.dislikes else 0.0
        u += self.quality_weight * (v["quality"] - 0.5)
        u += self.freshness_weight * math.exp(-v["age_days"] / 90)
        u -= self.fatigue * self.recent[-10:].count(t)   # satiation: variety matters
        return u

    def choose(self, cards: list[dict], threshold: float = 1.0):
        """Pick the best card if it beats the threshold (with noise), else reroll (None)."""
        noisy = [self.utility(c["item"]) + self.rng.normal(0, 0.4) for c in cards]
        best = int(np.argmax(noisy))
        return best if noisy[best] > threshold else None

    def react(self, v: dict) -> str:
        """After watching: complete / abandon, and sometimes an explicit like / dislike."""
        u = self.utility(v)
        self.recent.append(v["topic"])
        r = self.rng.random()
        if u > 1.8 and r < 0.5:
            return "like"
        if u < 0 and r < 0.4:
            return "dislike"
        return "complete" if r < sigmoid(u) else "abandon"


def tag_title(title: str, lexicon=None) -> dict[str, float]:
    """Title-only version of tag_moods (the notebook's §2 exercise)."""
    return tag_moods({"title": title})


def load_export(path: str) -> dict:
    """The JSON you download from ♥ Taste → Export data."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)
