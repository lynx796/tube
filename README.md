# tube

A personal, single-page video library for **YouTube**, **video.ethz.ch** and **PeerTube**, with a
suggestion box you train yourself, so you watch what *you* chose instead of what a feed pushes.

* **Box grid by category**: each box is a course, a playlist, a channel or a single long video.
  It shows where you left off ("Continue: Lecture 5 · 12 min left") and how much you've watched.
* **One player** for all sources: YouTube via the privacy-enhanced embed (with chapters); ETH
  lectures and PeerTube in a built-in player with 1–2× speed, slides/camera switch, quality and
  captions. Positions sync across devices. Nothing autoplays.
* **Suggestion box**: pick a mood (silly, video essay, technical, learn, something new), pick
  length ranges, get **three** cards with a short reason each. Your unlisted "watch later"
  playlist is prioritised; one card is reserved for a channel you haven't seen.
* **Your own algorithm**: TF-IDF + Rocchio profile, Beta/Thompson channel beliefs, online
  logistic regression over 8 features, MMR diversity. Everything is visible and resettable
  under **♥ Taste**. Read [docs/ALGORITHM.md](docs/ALGORITHM.md); rebuild it yourself in
  [playground/](playground/).

Footprint: one Node process (~80 MB RSS) plus a short-lived yt-dlp (~120 MB) when refreshing
YouTube. The container is capped at 512 MB.

---

## Deploy on the VPS

Requirements: Docker with the compose plugin, and nginx running in Docker on an external network
called `proxy` (set `PROXY_NETWORK` in `.env` if yours has another name). tube publishes no ports;
nginx reaches it on that network as `http://tube:8080`.

```sh
git clone git@github.com:<you>/tube.git && cd tube
cp config/config.example.yml config/config.yml   # then edit it (see below)
cp .env.example .env                             # passwords for protected ETH courses, if any
docker compose up -d --build
docker compose logs -f                           # watch the first sources resolve
docker compose exec tube wget -qO- http://127.0.0.1:8080/healthz   # {"ok":true}
```

Then copy [`deploy/nginx-tube.conf`](deploy/nginx-tube.conf) into the proxy's `conf.d/`, set the
hostname, and test and reload nginx inside its container (`nginx -t`, then `nginx -s reload`).
The site is public as shipped; the file explains the one line that makes it WireGuard-only.

The config is re-read a few seconds after you save `config/config.yml`, with no restart needed.
Problems (bad URLs, unknown moods) are shown at the top of the page.

**Updating**: `git pull && docker compose up -d --build`. yt-dlp updates itself daily inside the
container (YouTube changes often; stale yt-dlp versions break).

**Backup**: all state is one SQLite file in the `tube-data` volume
(`docker compose cp tube:/data/tube.db ./tube-backup.db`).

**Later, an identity provider**: put Authelia / oauth2-proxy / Authentik in front via nginx
`auth_request`, forward the user as `Remote-User`, and set `TUBE_USER_HEADER=Remote-User`.
Progress, likes and the model are already stored per user. See the comments in the nginx file.

## Configure

Everything is in `config/config.yml`, documented in [`config/config.example.yml`](config/config.example.yml).
In short:

```yaml
categories:
  - name: Education
    boxes:
      - source: https://video.ethz.ch/lectures/d-infk/2025/spring/263-3710-00L   # an ETH course
      - source: https://www.youtube.com/playlist?list=PLUl4u3cNGP61Oq3tWYp6V_F-5jb5L2iHb
        sequential: true             # suggestions only offer the next unwatched video
      - source: https://www.youtube.com/watch?v=kCc8FmEb1nY                        # one long video
  - name: Recreational education
    boxes:
      - source: https://tube.the-morpheus.de/c/the_morpheus_tutorials/videos      # PeerTube channel
        limit: 40
        moods: [technical]
      - title: Mixed bag
        videos: [https://youtu.be/…, https://video.ethz.ch/!v/…]

suggestions:
  queue: https://www.youtube.com/playlist?list=PL…   # your UNLISTED watch-later playlist
  likes:                                              # training data + candidate channels
    - url: https://www.youtube.com/@3blue1brown/videos
      moods: [learn, technical]
```

### Your watch-later queue

YouTube's real "Watch later" can't be read without logging in, and running your account cookies
from a datacenter IP risks flags. Instead: create a playlist, set it to **Unlisted**, save videos
to it, and put its URL in `suggestions.queue`. It's re-read every 2 hours.

### ETH lectures

* **Public courses** just work. Paste the course page URL (`/lectures/<dept>/<year>/<semester>/<number>`).
* **Password-protected courses** (lock icon on video.ethz.ch, with a course username/password from the
  lecturer): add `auth: { user: ${X_USER}, password: ${X_PASSWORD} }` to the box and the values to `.env`.
* **ETH-login-only courses** are not supported yet. Their videos are invisible without a login, so the
  box shows "N videos need an ETH login". The hook exists: `eth.session` (a Tobira session cookie)
  is already sent with every ETH request, and playback URLs are fetched fresh right before
  playing, so adding a login flow later only needs a way to obtain that cookie.

## Develop

```sh
npm install
npm run dev        # http://localhost:8080, uses ./config/config.yml and ./data
npm test
```

Needs Node ≥ 22 and `yt-dlp` on PATH (plus Deno or Node as its JS runtime for YouTube).

```
server/
  index.js            HTTP server + API
  config.js           YAML config, validation, hot reload
  catalog.js          sources → cache → box library + candidate pool; exploration
  db.js               SQLite schema (node:sqlite)
  sources/            youtube.js (yt-dlp, oEmbed, RSS) · eth.js (Tobira GraphQL) · peertube.js (REST + SepiaSearch)
  reco/               text.js (TF-IDF) · moods.js (tagger) · model.js (profile, Beta, logistic) · suggest.js (slate)
public/               index.html, app.js (grid + suggestion box), player.js, taste.js, styles.css
docs/ALGORITHM.md     how the recommender works, in detail
playground/           Jupyter notebook: build the same recommender yourself in Python
deploy/               nginx example
```

### API (all JSON; state-changing calls require `content-type: application/json`, same origin)

| | |
| --- | --- |
| `GET /api/library` | categories → boxes → items |
| `GET /api/progress`, `PUT /api/progress/:key` | watch positions (`{t, d, done?}`) |
| `POST /api/suggest` | `{moods, lengths, exclude}` → 3 cards + impression id |
| `POST /api/events` | `{type: pick·reroll·like·dislike·abandon·block, key, impression}` |
| `GET/POST /api/likes`, `DELETE /api/likes/:id` | your likes list |
| `GET /api/model`, `POST /api/model/reset` | weights, profile terms, channel beliefs |
| `PUT /api/moods` | mood override for `video:<key>` or `channel:<key>` |
| `GET /api/media/:key` | fresh playable URLs (ETH, PeerTube) |
| `GET /api/export` | everything, for the playground notebook |
