# tube

A personal, single-page video library for **YouTube**, **video.ethz.ch** and **PeerTube**, with a
suggestion box you train yourself, so you watch what *you* chose instead of what a feed pushes.

* **Your own library, per token**: on first visit you generate a session token (no account, no
  email). Your categories and boxes are edited right on the page (**✎ Edit library**): each box
  is a course, a playlist, a channel, a single long video or your own hand-picked list. It shows
  where you left off ("Continue: Lecture 5 · 12 min left") on every device you open with the token.
* **One player** for all sources: YouTube via the privacy-enhanced embed (with chapters); ETH
  lectures and PeerTube in a built-in player with 1–2× speed, slides/camera switch, quality and
  captions. Positions sync across devices. Nothing autoplays, and when a video ends tube replaces
  YouTube's wall of recommendations with its own quiet end screen (next in this box, or back).
* **Calm thumbnails**: show them, mute them (greyscale, dimmed) or hide them and choose by title.
* **Suggestion box**: pick a mood (silly, video essay, technical, learn, something new), pick
  length ranges, get **three** cards with a short reason each. Your unlisted "watch later"
  playlist (set in ⚙ Settings) is prioritised; one card is reserved for a channel you haven't seen.
* **Your own algorithm**: TF-IDF + Rocchio profile, Beta/Thompson channel beliefs, online
  logistic regression over 8 features, MMR diversity. Everything is visible and resettable
  under **♥ Taste**. Read [docs/ALGORITHM.md](docs/ALGORITHM.md); rebuild it yourself in
  [playground/](playground/).

Footprint: one Node process (~80 MB RSS) plus a short-lived yt-dlp (~120 MB) when refreshing
YouTube. The container is capped at 512 MB. Per-token limits keep it that way when several people
use one server (see [Limits](#limits)).

---

## Deploy on the VPS

Requirements: Docker with the compose plugin, and nginx running in Docker on an external network
called `proxy` (set `PROXY_NETWORK` in `.env` if yours has another name). tube publishes no ports;
nginx reaches it on that network as `http://tube:8080`.

```sh
git clone git@github.com:<you>/tube.git && cd tube
cp config/config.example.yml config/config.yml   # server settings (see below)
cp .env.example .env                             # set TUBE_SIGNUP_CODE (openssl rand -base64 18)
docker compose up -d --build
docker compose logs -f                           # watch the first sources resolve
docker compose exec tube wget -qO- http://127.0.0.1:8080/healthz   # {"ok":true}
```

Then copy [`deploy/nginx-tube.conf`](deploy/nginx-tube.conf) into the proxy's `conf.d/`, set the
hostname, and test and reload nginx inside its container (`nginx -t`, then `nginx -s reload`).
The site can be public: every library needs a token, and creating one needs the signup code. The
nginx file also explains the one line that makes it WireGuard-only.

The config is re-read a few seconds after you save `config/config.yml`, with no restart needed.
Problems are written to the log (`docker compose logs tube`).

**Updating**: `git pull && docker compose up -d --build`. yt-dlp updates itself daily inside the
container (YouTube changes often; stale yt-dlp versions break).

**Backup**: all state is one SQLite file in the `tube-data` volume
(`docker compose cp tube:/data/tube.db ./tube-backup.db`).

**Later, an identity provider**: put Authelia / oauth2-proxy / Authentik in front via nginx
`auth_request`, forward the user as `Remote-User`, and set `TUBE_USER_HEADER=Remote-User`.
Those users get their own library without a token. See the comments in the nginx file.

### Moving old data into a token

Before tokens, everything (progress, likes, ratings, learned weights) belonged to one anonymous
user, and the library lived in `config.yml`. To move all of it into a token once:

```sh
docker compose exec tube node server/claim.js new --import-config   # prints a new token
# or, with a token you generated on the page:
docker compose exec tube node server/claim.js tube_… --import-config
```

`--import-config` copies `categories`, `suggestions.likes` and `suggestions.queue` from
`config.yml` into that token's library. Afterwards delete them from `config.yml`; the server
ignores them and logs a reminder while they are there.

## Sessions, tokens and what is stored

* On first visit the page asks you to **generate a token** (needs `TUBE_SIGNUP_CODE` from `.env`)
  or **paste one** you already have. The token is a 192-bit random string (`tube_…`). It is kept in
  an HttpOnly cookie for 400 days, so you only paste it again on a new device or browser. ⚙ Settings
  shows it, with sign-out and "delete my library".
* The server stores **only the SHA-256 hash** of the token, as your user id. Under that id it stores
  your categories and boxes, watch progress, likes, ratings, blocked channels, suggestion history,
  learned weights and settings. All of it is small (kilobytes per person), so it lives on the server,
  not in the browser. The page says so on the token screen and in Settings.
* No email, no recovery: a lost token means a lost library. ⚙ Settings → Export gives you everything
  as JSON.
* Without `TUBE_SIGNUP_CODE` creating tokens is switched off (existing tokens keep working);
  `TUBE_OPEN_SIGNUP=1` allows it without a code (for a private network only; `npm run dev` sets it).

### Limits

Every source someone adds is fetched by the server, so each token is capped: 30 categories,
150 boxes, 100 videos per hand-picked list, 150 likes, at most 300 videos fetched per playlist or
channel (200 if the box sets no limit). Rate limits: 5 new tokens per IP per hour (200 per day
overall), 30 sign-in attempts per IP per hour, 60 added sources and 10 forced refreshes per token
per hour. Sources of libraries unused for 30 days stop being refreshed (they wake up on the next
visit). Sources are cached once for everyone: two people with the same playlist cause one fetch.

## Configure

`config/config.yml` holds server-wide settings only (title, refresh intervals, exploration),
documented in [`config/config.example.yml`](config/config.example.yml). Libraries are edited on the page.

### Adding boxes

**✎ Edit library** → **+ New category**, then **Add a box** in it. Paste a link:

* YouTube: `playlist?list=…`, a channel (`…/@name/videos`), a single video
* video.ethz.ch: a course page (`/lectures/<dept>/<year>/<semester>/<number>`), `/!s/<series>`, `/!v/<video>`, `/!p/<playlist>`
* PeerTube: `/c/<channel>`, `/a/<account>`, `/w/p/<playlist>`, `/w/<video>` on any instance

…or choose **Hand-picked list** and paste several video links. Under *More options*: description,
order (oldest/newest first), "only the first N videos", default moods for the suggestion box,
"only suggest the next unwatched video" (on by default for ETH courses), and for ETH the player
and a course login. Edit mode also renames, reorders (← → ↑ ↓), moves and removes.

### Your watch-later queue

YouTube's real "Watch later" can't be read without logging in, and running your account cookies
from a datacenter IP risks flags. Instead: create a playlist, set it to **Unlisted**, save videos
to it, and paste its link in **⚙ Settings**. It's re-read every 2 hours.

### ETH lectures

* **Public courses** just work. Paste the course page URL (`/lectures/<dept>/<year>/<semester>/<number>`).
* **Password-protected courses** (lock icon on video.ethz.ch, with a course username/password from the
  lecturer): enter the course login in the box's *More options*. It is stored on the server
  (unencrypted, so the server can fetch the course), and the page says so.
* **ETH-login-only courses** are not supported yet. Their videos are invisible without a login, so the
  box shows "N videos need an ETH login". The hook exists: `eth.session` (a Tobira session cookie)
  is already sent with every ETH request, and playback URLs are fetched fresh right before
  playing, so adding a login flow later only needs a way to obtain that cookie.

## Develop

```sh
npm install
npm run dev        # http://localhost:8080, uses ./config/config.yml and ./data, open signup
npm test
```

Needs Node ≥ 22 and `yt-dlp` on PATH (plus Deno or Node as its JS runtime for YouTube).

```
server/
  index.js            HTTP server + API, session guard, rate limits
  auth.js · users.js  tokens (only hashes stored), cookies, users table, settings, deletion
  library.js          per-user categories + boxes: validation, CRUD, limits
  claim.js            one-time move of pre-token data / config.yml library into a token
  config.js           YAML server config, hot reload
  catalog.js          sources → shared cache → per-user box library + candidate pool; exploration
  db.js               SQLite schema (node:sqlite)
  sources/            index.js (which provider) · youtube.js (yt-dlp, oEmbed, RSS) · eth.js (Tobira GraphQL) · peertube.js (REST + SepiaSearch)
  reco/               text.js (TF-IDF) · moods.js (tagger) · model.js (profile, Beta, logistic) · suggest.js (slate)
public/               index.html, app.js (grid, edit mode, suggestion box), gate.js (token screen), editor.js (forms),
                      settings.js, player.js, taste.js, styles.css
docs/ALGORITHM.md     how the recommender works, in detail
playground/           Jupyter notebook: build the same recommender yourself in Python
deploy/               nginx example
```

### API (all JSON; state-changing calls require `content-type: application/json`, same origin)

Everything except `/api/session*` needs the `tube_token` cookie (else 401 `{needToken: true}`).

| | |
| --- | --- |
| `GET /api/session` | `{signedIn, mode, token?, settings}` or `{signedIn: false, signup: open·code·closed}` |
| `POST /api/session/new`, `POST /api/session`, `DELETE /api/session` | new token (`{code}`), sign in (`{token}`), sign out |
| `DELETE /api/account` | delete the library and everything else of this token |
| `GET/PUT /api/settings` | `{queue, thumbnails: show·muted·hide}` |
| `GET /api/library` | categories → boxes → items (each box with its editable `edit` settings) |
| `POST /api/categories`, `PATCH/DELETE /api/categories/:id`, `PUT /api/categories/order` | categories |
| `POST /api/categories/:id/boxes`, `PUT /api/categories/:id/boxes/order`, `PUT/DELETE /api/boxes/:id` | boxes |
| `GET /api/progress`, `PUT /api/progress/:key` | watch positions (`{t, d, done?}`) |
| `POST /api/suggest` | `{moods, lengths, exclude}` → 3 cards + impression id |
| `POST /api/events` | `{type: pick·reroll·like·dislike·abandon·block, key, impression}` |
| `GET/POST /api/likes`, `DELETE /api/likes/:id` | your likes list |
| `GET /api/model`, `POST /api/model/reset` | weights, profile terms, channel beliefs |
| `PUT /api/moods` | mood override for `video:<key>` or `channel:<key>` |
| `GET /api/media/:key` | fresh playable URLs (ETH, PeerTube) |
| `GET /api/export` | everything, for the playground notebook |
