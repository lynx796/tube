# How the suggestion box works

This is a small, fully transparent recommender. It does not use YouTube's recommendations, any
cloud model, or any opaque embedding. Everything it knows comes from sources you chose and from
signals you gave it, and every number it uses is visible in **♥ Taste**.

Everything below is **per session token**: each library has its own candidate pool, profile,
channel beliefs, learned weights and exploration searches. Nothing one person does changes
another person's suggestions. (Only the fetched video lists are shared, as a cache.)

It combines four classic techniques, each solving one problem:

| Problem | Technique | Where |
| --- | --- | --- |
| What is this video about? | TF-IDF text vectors | `server/reco/text.js` |
| What mood is it? | Rule-based tagger (keyword lexicon + defaults + your corrections) | `server/reco/moods.js` |
| What do *you* like (topics)? | Rocchio profile vector | `server/reco/model.js` → `buildState` |
| Which channels do you like, and how sure are we? | Beta–Bernoulli per channel + Thompson sampling | `model.js` → `channels`, `sampleBeta` |
| How much should each factor count? | Online logistic regression (learning to rank, pointwise) | `model.js` → `sgdStep` |
| Three good *and* different cards, one of them new | Greedy MMR + a reserved exploration slot | `server/reco/suggest.js` |

The playground notebook (`playground/`) rebuilds every one of these in Python, step by step.

---

## 0. The pipeline at a glance

```
sources you chose ──► candidate pool ──► hard filters ──► features x ──► score w·x ──► slate of 3 ──► you
  (boxes, liked           (~hundreds to      (mood, length,     (8 numbers     (learned       (MMR + explore
   channels, watch-        a few thousand)    watched, blocked)  per video)     weights)        slot)
   later, exploration)                                                                           │
        ▲                                                                                        │
        └───────────── profile, channel beliefs and weights are updated from what you do ◄───────┘
```

Every "Show me 3" is logged as an **impression**: what you asked, what was shown, and the exact
feature vectors used. When you pick, reroll, like, dislike, finish or abandon something, that
impression is what the learner trains on.

---

## 1. Candidate pool: where videos come from

Only from sources you chose:

| Origin | What | Why it's there |
| --- | --- | --- |
| `queue` | your unlisted "watch later" YouTube playlist | things you already decided you want; strongly boosted |
| `box` | every box in your library (courses, playlists, channels, hand-picked lists) | your curated library |
| `liked` | the latest ~30 uploads of each channel in your likes list | your "subscriptions" |
| `explore` | PeerTube (SepiaSearch) and YouTube searches built from *your* profile terms | controlled discovery |

Courses are special: for ETH series (and any box with `sequential: true`) only the **next
unwatched lecture** is a candidate. Lecture 17 is never suggested before lecture 3.

**Exploration queries** are derived every 6 hours from the strongest words of your profile
(§4), e.g. `"rust compiler"`, plus one query per mood (`"video essay <your top term>"`,
`"tutorial <term>"`, ...). With no history yet, generic cold-start queries are used. They are listed in
♥ Taste so you always know what is being searched on your behalf.

---

## 2. Text features: TF-IDF

To compare videos we turn each into a vector of word weights.

1. **Document**: title ×3, title bigrams (`machine_learning`), tags ×2, description (first 600
   characters, with ad lines removed: lines with links, "sponsor", "Werbung", etc., and any other
   line repeating a brand named in them).
2. **Tokenize**: lowercase, strip accents (ü→u), split on non-letters, drop stopwords (English +
   German) and pure numbers.
3. **TF** (term frequency), sublinear: `tf(t, d) = 1 + log(count of t in d)`. The tenth mention of
   "python" says less than the first.
4. **IDF** (inverse document frequency): `idf(t) = log((N + 1) / (df(t) + 1)) + 1`, where N = number
   of documents and df(t) = how many contain t. Words that appear everywhere ("tutorial") weigh
   little; rare, specific words ("ghostscript") weigh a lot.
5. **Weight** `w(t, d) = tf · idf`, then **L2-normalise** the vector to length 1.

With unit vectors, the **cosine similarity** of two videos is just their dot product, in [0, 1]
for these non-negative vectors (−1..1 once negatives enter the profile).

*Why not neural embeddings?* They'd be better at synonyms ("car" ≈ "automobile"), but need a model
in memory (hundreds of MB) or an API. TF-IDF is tiny, fast, explainable ("matched: compiler, rust"),
and good enough when titles are specific. The notebook has an exercise to swap it out.

---

## 3. Moods: a transparent rule-based tagger

Moods (`silly`, `essay`, `technical`, `learn`) are tags with a confidence in [0, 1].

* A **lexicon** per mood of `(pattern, weight)` pairs in English and German, e.g.
  `"video essay"` 4, `"tutorial"` 2, `"vorlesung"` 3, `"try not to laugh"` 3.
* Each match adds `weight × field factor` (title 1.0, tags 0.75, channel 0.75, description 0.35).
* **Defaults** add 3 points: box `moods:`, liked-channel `moods:`; ETH lectures get `learn`.
* **Duration priors** add 0.5 (short → silly, 15–100 min → essay, 40+ min → learn), but only if there is
  already some evidence.
* Points → confidence: `conf = 1 − exp(−score / 2)`. One strong title hit (~2 pts) → 0.63, two →
  0.86. A mood is assigned at `conf ≥ 0.35`.
* **Your corrections win**: in the player, "Moods" lets you fix the tags for a video or a whole
  channel (stored as overrides, confidence 1.0).

When you ask for moods M, a candidate's `mood` feature is `max(conf[m] for m in M)`. Videos tagged
with *other* moods are filtered out; untagged videos are a fallback only when fewer than three
tagged ones fit.

"✨ Something new" isn't a content mood, it's a **mode**: only channels you have never interacted with.

---

## 4. Your topic profile: Rocchio

The profile is one TF-IDF-style vector: "the average of what you like minus what you don't".

```
profile = normalise( Σ_events  s(type) · decay(age) · vector(video) )
```

| Signal | s (profile) | Meaning |
| --- | --- | --- |
| video in your likes list | +1.0 | strongest positive (no decay) |
| 👍 like | +1.0 | |
| finished (≥ 90%) | +0.6 | implicit: you watched it all |
| picked from suggestions | +0.3 | implicit: it looked appealing |
| shown but not picked | −0.1 | very weak: maybe just not now |
| abandoned (< 25% of a suggested video) | −0.4 | |
| 👎 dislike | −1.0 | |

Liked **channels** add the average vector of their recent videos. `decay = 0.5^(age / 120 days)`, so
your taste can drift and the profile follows. Liked items never decay.

`relevance(video) = profile · vector(video)`, the cosine similarity. The words with the biggest
`profile[t] × video[t]` products are the "Close to what you like: ..." explanation.

This is the **Rocchio algorithm** from 1970s information retrieval (relevance feedback). It's
exactly what you'd use to personalise SearXNG: build the profile from results you click, re-rank
new results by cosine.

---

## 5. Channel affinity: Beta–Bernoulli + Thompson sampling

Text similarity misses *quality* and *style*: two channels can cover the same topic and you love
one. So every channel gets a belief about "probability you'll like a video from it":

```
θ_channel ~ Beta(α, β),   α = 1 + Σ positive signals,   β = 1 + Σ negative signals
```

`Beta(1, 1)` is uniform: no idea. A liked channel starts at α += 3. A pick adds 0.3, a like 1, a
dislike adds 1 to β, etc. (same weights as the table above, decayed the same way). The mean `α / (α+β)`
is the estimated like-rate, shown in ♥ Taste.

**Thompson sampling**: instead of using the mean, each request *draws* a random θ from each
channel's Beta distribution and uses that draw as the feature (`θ − 0.5`). Why:

* A channel with lots of evidence has a narrow distribution, so its draw is ≈ its mean.
  Reliable.
* A channel with little evidence has a wide distribution, so sometimes it draws high and gets a
  chance. That's **exploration in exactly the right amount**: uncertainty is explored, and once
  the data says a channel is bad, its draws stay low.

This is the standard answer to the multi-armed bandit "explore vs exploit" dilemma, and it needs
no tuning parameter.

---

## 6. The score: a learned linear model

Each candidate becomes a feature vector **x**:

| Feature | Value | Starting weight (prior) |
| --- | --- | --- |
| `bias` | 1 | 0 |
| `relevance` | cosine(profile, video) | 2.0 |
| `channel` | Thompson draw − 0.5 | 1.5 |
| `mood` | match confidence for your chosen moods | 1.0 |
| `freshness` | `exp(−age_days / 90)` (0.3 if unknown) | 0.3 |
| `novelty` | 1 if you've never interacted with the channel | 0.0 |
| `queue` | 1 if in your watch-later playlist | 1.5 (never below 1.0) |
| `resume` | 1 if started and not finished | 0.5 |

`score = w · x`. The prior weights encode sensible defaults; **learning adjusts them to you**:

### Online logistic regression

Interpret `p = σ(w · x) = 1 / (1 + e^(−w·x))` as "probability you'd want this". After each
signal tied to an impression, take one stochastic gradient step on the log-loss, with L2
regularisation **towards the prior** (not towards zero):

```
w ← w + η · s · [ (y − p) · x  −  λ · (w − w₀) ]
```

* `y` = 1 for picked / liked / finished, 0 for shown-not-picked / disliked / abandoned.
* `s` = how much to trust the label (pick 1, the other two cards 0.5, reroll 0.3, finish 0.5, ...).
* `η = 0.1` learning rate, `λ = 0.02` pull back to the prior. Weights are clipped to [−5, 5].
* `(y − p) · x` is the gradient of the log-likelihood. If you picked something the model gave low
  p, every feature that was "on" for it gets more weight. Features that were 0 don't change.

Example: if you consistently pick fresh videos over old ones, `freshness` grows; if you keep
picking from new channels, `novelty` turns positive. The **queue floor** (≥ 1.0) is a deliberate
constraint: you asked for watch-later to always be prioritised.

**Why log the features at impression time?** Profiles and channel beliefs change. To learn "was
this a good recommendation", the model must see the features *as they were when it made the
choice*. Recomputing them later would leak the outcome into the input. This is the most common bug
in home-made recommenders.

---

## 7. Building the slate of three

1. **Filter**: right length, not finished, not disliked, not a blocked channel, not one of your
   liked example videos, not live; for courses only the next lecture; for "Something new" only
   unseen channels.
2. **Score** every remaining candidate.
3. **Two exploit cards** by greedy **Maximal Marginal Relevance (MMR)**:
   `pick argmax score − 1.0 · max_similarity_to_already_chosen − 2.0 · [same channel]`.
   You get the best *and* different, not three videos from one channel about one topic.
4. **One explore card**: the best-scoring candidate from a channel you've **never** interacted
   with (from liked-channel feeds, boxes or exploration searches), again MMR-diversified. Its
   `novelty` feature is 1, and the card says "Something new". If none fits, a third exploit card.
5. Log the impression; show the cards with their "why" lines.

**"↻ Three others"** logs a weak "no" for all three and excludes them. **Picking** one logs `y=1`
for it and `y=0` (half weight) for the other two.

---

## 8. Why this resists algorithm drift

* **Closed world**: candidates only come from sources you listed or searches built from *your*
  profile terms. No trending feed, no engagement optimisation.
* **No autoplay into recommendations**: a video ends, nothing else starts by itself.
* **Exploration is bounded**: at most one card in three is new unless you ask for "Something new".
* **Everything is inspectable and reversible**: weights, profile words, channel beliefs, blocked
  channels, exploration queries, and every raw signal (export).
* **You can steer it directly**: likes list, mood corrections, 👍/👎, block, reset weights.

## 9. Known limitations / ideas

* TF-IDF has no synonyms, and German compounds don't stem. Try character n-grams or a small
  embedding model (notebook exercise).
* The mood lexicon is hand-written. A multinomial Naive Bayes trained on your corrections would
  learn it (notebook exercise).
* Logistic regression is pointwise; a pairwise loss (picked ≻ not picked, as in BPR/RankNet) fits
  the "pick one of three" data more naturally (notebook exercise).
* Exploration searches on YouTube still use YouTube's search ranking for *which* results come back;
  the PeerTube side (SepiaSearch) is neutral.

## 10. Mapping to SearXNG later

| tube | SearXNG personalisation |
| --- | --- |
| candidate pool | the results SearXNG returns for a query |
| TF-IDF of title/description | TF-IDF of result title/snippet/URL |
| Rocchio profile | profile from results you clicked / bookmarked |
| channel Beta | domain Beta (do you like results from this site?) |
| logistic weights over features | re-rank features: engine rank, profile cosine, domain θ, freshness |
| impressions + picks | result page + click logs (position bias matters: see notebook) |
| MMR | diversify the first page |
