# Recommender playground

Rebuild tube's suggestion algorithm yourself, in Python, one technique at a time, then test it
against a simulated user and against your own exported data.

```sh
cd playground
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
jupyter lab recommender_playground.ipynb
```

* `recommender_playground.ipynb`: the course. Each section explains one idea, asks you to implement a
  function (`raise NotImplementedError`), and checks it. Unimplemented functions fall back to the
  reference, so *Run All* always works and your code takes over as you write it.
* `solutions.py`: reference implementations (and the simulated world/user). Peek when stuck.
* Your data: in tube, **♥ Taste → Export data**, save as `playground/tube-export.json` (git-ignored),
  run section 8.

What you'll build: TF-IDF and cosine similarity · a rule-based tagger · Rocchio relevance feedback ·
Beta–Bernoulli bandits with Thompson sampling (vs greedy and ε-greedy) · online logistic regression
regularised towards a prior · MMR diversification with an exploration slot · a closed-loop simulation ·
offline replay evaluation (hit@1) · a SearXNG re-ranking sketch.

Background for every step: [`../docs/ALGORITHM.md`](../docs/ALGORITHM.md).
