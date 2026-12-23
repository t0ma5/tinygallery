# Tiny Gallery

A small, fast photo gallery for **one photographer**, running entirely on Cloudflare's free tier:
Pages for the site, Pages Functions for the API, **D1** for the database and **R2** for the photos.
No framework, no build step, nothing to install: about 5,300 lines of plain JavaScript, HTML and CSS, plus two small vendored libraries for QR codes and ZIP files.

Minimal dark design: full-screen covers, a masonry grid, a clean photo viewer,
easy downloads, and private album links you can share with anyone.

- **Live demo:** <https://tinygallery.pages.dev/>
- **Private folder (demo):** <https://tinygallery.pages.dev/f/RtcvX8TEzivg>

![Home page with full-screen cover](docs/screenshots/home.jpg)

| Albums on the home page | Private folder |
|---|---|
| ![Album cards](docs/screenshots/home-albums.jpg) | ![Private folder cover](docs/screenshots/folder.jpg) |
| **Album grid with Download all** | **Photo viewer with slideshow, share, download and zoom** |
| ![Album grid](docs/screenshots/album.jpg) | ![Photo viewer](docs/screenshots/viewer.jpg) |

**On a phone:** cover, album grid and viewer.

![Phone screens](docs/screenshots/mobile.jpg)

**Slideshow** for a TV at a party: speed, shuffle and a QR code guests can scan to open the album.

![Slideshow with QR code](docs/screenshots/slideshow.jpg)

**Admin panel** at `/admin`:

| Settings and home page | Albums, drag to reorder |
|---|---|
| ![Admin settings](docs/screenshots/admin-overview.jpg) | ![Admin albums](docs/screenshots/admin-albums.jpg) |
| **Private folder page: cover, link, QR code, password, expiry, downloads, favourites, its albums** | **Album: upload, select to move or delete, reorder** |
| ![Admin private folder](docs/screenshots/admin-folder.jpg) | ![Admin album editor](docs/screenshots/admin-album.jpg) |

**Trash:** deleted photos and albums can be restored for 7 days.

![Admin trash](docs/screenshots/admin-trash.jpg)

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Deploy your own](#deploy-your-own)
- [Local development](#local-development)
- [Costs and limits](#costs-and-limits)
- [Custom domain and moving accounts](#custom-domain-and-moving-accounts) · [Image domain](#image-domain)
- [Storage billing (optional)](#storage-billing-optional)
- [Security and privacy](#security-and-privacy)
- [Known limitations](#known-limitations)
- [Project structure](#project-structure)
- [Credits](#credits) · [License](#license)

---

## Features

**For visitors**
- Full-screen cover with the site name, then album cards; each album opens with its own cover.
- Masonry grid that keeps left-to-right order (2 columns on phones, 3 on laptops, 4 on large screens).
- Photo viewer with keyboard arrows, swipe, **pinch / double-tap / wheel zoom** and drag to pan.
  Past the display resolution it quietly loads the original, so zoomed detail stays sharp.
- **Download** the original with its original file name, from the grid (hover) or the viewer.
- **Slideshow** button in the viewer: full screen, loops forever and keeps the screen awake, so a TV or laptop
  can show an album at a party or wedding. While it plays: **3, 5 or 10 seconds** per photo, **Shuffle** (every
  photo once before repeating) and a **QR code** in the corner so guests can open the album on their phones.
  A tap shows the controls, a second tap, Esc or Space stops it. The choices are remembered in that browser.
- **Download all** as one ZIP of the originals (or only the favourites while that filter is on), made in the
  browser. Chrome and Edge on a computer write it straight to disk; elsewhere it is built in memory first.
- **Share** button: the device's own share sheet (phones, Safari, Chrome, Edge), copy-link fallback elsewhere.
- **Link previews** (WhatsApp, Messenger, Slack, ...) with title, description and cover photo.
- Big albums load 100 photos at a time as you scroll.
- Self-hosted Montserrat font: no Google Fonts, no trackers. Cookies only for unlocking a password-protected folder.

**For people you share a private folder with**
- **Favourites:** a heart on each photo and in the viewer, an optional name asked once, and a **♥ N** button
  that shows only the picked photos. No account needed; picks are kept per browser.
- Optional **password** and **expiry date** per folder, set by the photographer.

**For the photographer (admin at `/admin`)**
- One admin account, one password (a Cloudflare secret). No sign-ups, no user management.
- Albums with title and date, shown on the **home page**, **hidden**, or inside a **private folder**.
- **Drag to reorder** albums and photos (mouse or touch), and **Sort by date taken** (read from EXIF at upload).
- The album editor shows photos in **justified rows** at their real shape, so portrait and landscape are easy to
  mix, with a landscape / portrait count and an **S / M / L** row size.
- Drag-and-drop upload of many photos at once, **3 at a time**, kept in the order chosen. The browser makes the
  display (2400 px) and thumbnail (900 px) copies, the original is kept for download.
- **No duplicates:** the same file is never added twice to one album (SHA-256 fingerprint checked in the browser
  and on the server). Photos uploaded before fingerprints existed are matched by file name and size.
- Optional **watermark** text on the display copies of new uploads (thumbnails and originals stay clean).
- **Select photos** in the album editor to **move** them to another album or **delete** many at once
  (thousands too: they go in parts of 1,000, with progress).
- **Trash:** deleted photos and albums stay **7 days** and can be restored, then they are removed for good
  the next time the admin page is opened.
- **Remove GPS location** from originals before upload (on by default): blanks the location in EXIF and XMP,
  keeps the date and everything else.
- **Private folders** to share with clients, friends or family: an unguessable link (`/f/<12 random characters>`), listed like
  albums, each with its own page: its albums and **+ New album**, **New link** to revoke, optional **password**, **link expiry date**, a **QR code** (PNG to save or print),
  **when it was last opened**, and the **favourites** people picked (thumbnails, who picked them, and
  **Copy file names** for your editing software).
- **Downloads switch** per album and per folder (on by default). Off hides the buttons and stops serving
  originals, so zoom stays at the display resolution.
- **Views and downloads** per album, views and favourites per folder (your own visits are not counted).
- **Cover photos:** up to 5 for the home page (one shown at random on each visit), one per folder and per album.
  Every choice saves at once; the current album cover is marked in the photo grid. Any photo can be a
  cover: the chooser loads one album's photos at a time, only when opened, so the admin stays fast.
- **Open** any photo in the album editor for a quick full-size preview (arrow keys to browse).
- Search for albums and folders (ignores accents: "seinajoki" finds "Seinäjoki").
- Site name setting, storage used and photo count. Storage is recounted once a day on whichever admin page is
  opened first, after trash was removed for good, and on **Recount**. The automatic recount only counts.
  **Recount** also finds files left by uploads that never finished (closed tab, lost connection) once they are
  a day old, shows how many and how big, and removes them only after you confirm. Sizes are in decimal units
  like Cloudflare's dashboard (1 GB = 10⁹ bytes).
- Optional **[monthly storage billing](#storage-billing-optional)**: a Billing page with each month's highest
  storage and fee, for when you host galleries for someone else.
- **Log out on all devices**, for a lost phone or laptop.

---

## How it works

```mermaid
flowchart LR
  V[Visitor browser] -->|static files| S[Pages static assets<br>public/]
  V -->|/ , /f/*, /a/*| P[Page functions<br>add link-preview tags]
  V -->|/api/*| A[API function]
  V -->|key/t, key/d| G[Image domain<br>optional, IMG_URL] --> R
  V -->|/img/key/size| I[Image function]
  AD[Admin browser<br>resizes photos] -->|/api/admin/*| A
  A --> D[(D1<br>albums, folders,<br>photos, settings)]
  P --> D
  A --> R[(R2<br>key/o, key/d, key/t)]
  I --> C[Edge cache] --> R
```

### Pieces

| Piece | What it does |
|---|---|
| `public/` | Static site served by Cloudflare Pages: one HTML shell for all public pages (`index.html`), the admin (`admin.html`), `app.js`, `admin.js`, `style.css`, fonts. Pages renders it in the browser. |
| `functions/api/[[path]].js` | JSON API. Public: `/api/home`, `/api/f/<token>`, `/api/album/<slug>`. Admin: everything under `/api/admin/*`. |
| `functions/img/[[path]].js` | Serves photos from R2 at `/img/<key>/<t\|d\|o>` (thumb, display, original), with year-long immutable caching and an edge cache. `?dl` forces a download with the original file name. With an [image domain](#image-domain) set, only originals and downloads come through here. |
| `public/_routes.json` | Runs Functions only on `/`, `/a/*`, `/api/*`, `/f/*` and `/img/*`; everything else is a static file, and unknown addresses get `404.html`. |
| `functions/index.js`, `functions/f`, `functions/a` | Return the same HTML shell with Open Graph tags filled in on the server, because chat apps do not run JavaScript. |
| `lib/` | Shared code: page data and access rules (`data.js`), link previews (`og.js`), trash (`trash.js`), optional billing (`billing.js`), sessions and helpers (`util.js`). |
| **D1** (SQLite) | `albums`, `folders`, `photos`, `favorites`, `trash`, `storage_days`, `settings`, `login_attempts`. See [`schema.sql`](schema.sql); upgrades in [`migrations/`](migrations). |
| `scripts/setup.mjs` | One-command setup on your Cloudflare account. |
| **R2** | Three files per photo under a random 20-character key: `<key>/o` original, `<key>/d` display JPEG, `<key>/t` thumbnail JPEG. |

### URLs

| URL | Page |
|---|---|
| `/` | Home: public albums (folder_id empty and not hidden) |
| `/a/<slug>` | Public album |
| `/f/<token>` | Private folder: its albums, with the folder name on the cover |
| `/f/<token>/<slug>` | Album inside a private folder |
| `/admin` | Admin panel |

### Uploads

Resizing happens **in the admin's browser** (canvas, EXIF orientation applied), so the server never decodes
images and stays far below the 10 ms CPU limit of the free plan. The browser also adds the optional watermark to
the display copy and works out a SHA-256 fingerprint of the file. A file already in the album is skipped before
anything is uploaded. Photos upload 3 at a time, in two steps:

1. The browser makes a random 20-character key (secure random, like the server's tokens) and sends each file with
   `PUT /api/admin/upload/<key>/<t|d|o>`, streamed straight into R2 (the function never reads the bytes). The
   server never overwrites the files of a key that is already in use.
2. `POST /api/admin/albums/<id>/photos` with up to **15** uploaded photos checks each one's three files and adds
   them to the album in one database write, in order. A photo whose file another tab or device added meanwhile
   is reported as a duplicate and its uploaded files are removed. A save is sent when 15 photos are ready, 30
   seconds after the first one waiting, and at the end, so new photos appear in the grid in groups.

That is about **3.1 function requests per photo** (3 file uploads and a fifteenth of a save), down from 5 when
each photo had its own key request and save. 15 is the most one save can take on the free plan: a request may
make 50 calls to R2 and D1, and a save checks 3 files per photo and makes 4 other calls (49 in all). A 22 MB
original uploads in a few seconds.

### Access rules

- A **public** album opens for everyone.
- An album in a **private folder** opens only with that folder's token in the URL, otherwise "Not available".
- A folder with a **password** asks for it first; the right password sets a signed cookie for 30 days.
  Changing the password locks out everyone who used the old one.
- After its **expiry date** a folder shows "Link expired".
- Locked and expired folders never reveal their name or cover, not even in link previews.
- **Hidden** albums are visible to the admin only.
- **Originals** (download and full-size zoom) are served only while visitors may have them: not with downloads
  off, not from a hidden album, not from a folder past its expiry date. The logged-in admin still gets them.
- Deleting a folder makes its albums **hidden**, never public, so nothing private leaks onto the home page.
- The admin can preview any album.
- Photos and albums in the **trash** are gone from every page; their originals are not served to anyone (thumbnails and
  display copies stay reachable only to someone who already has their random address) until restored or removed
  for good. With an [image domain](#image-domain), a removed photo's thumbnail and display copy can stay in
  Cloudflare's cache for up to a year, still only for someone who has the address.

---

## Deploy your own

You need a Cloudflare account (free plan is fine), Node.js 18+ for `npx`, and R2 enabled in the dashboard
(R2 asks for a payment method even on the free tier).

```bash
git clone https://github.com/t0ma5/tinygallery.git
cd tinygallery
npx wrangler login
```

### One command

```bash
node scripts/setup.mjs
```

It asks for a project name, site name and footer link, then creates the D1 database and R2 bucket, writes
`wrangler.toml`, creates the tables and the Pages project, asks you to type the admin password, and deploys.
Afterwards open `https://<name>.pages.dev/admin`.

(Cloudflare's "Deploy to Cloudflare" button only supports Workers projects; Tiny Gallery is a Pages project,
so the script does that job.)

### By hand

1. **Create the database and the bucket.** Use your own names if you like.
   ```bash
   npx wrangler d1 create tinygallery
   npx wrangler r2 bucket create tinygallery
   ```
2. **Edit `wrangler.toml`**: set `name` (your Pages project, it becomes `<name>.pages.dev`),
   `database_id` (printed by the previous step), `bucket_name`, and the default site name in `PHOTOGRAPHER`.
   Set `IMG_URL = ""` for now (it points at the demo's image domain); see [Image domain](#image-domain) to add yours later.
   Remove the `BILLING` line (the demo shows the Billing page) unless you [bill for storage](#storage-billing-optional).
3. **Create the tables.**
   ```bash
   npx wrangler d1 execute tinygallery --remote --file schema.sql
   ```
4. **Create the Pages project.** The `--force` flag makes a classic Pages project with a `pages.dev` address.
   ```bash
   npx wrangler pages project create tinygallery --production-branch main --force
   ```
5. **Set the admin password.** You type it at the prompt; it is stored encrypted at Cloudflare.
   ```bash
   npx wrangler pages secret put ADMIN_PASSWORD --project-name tinygallery
   ```
6. **Deploy.** Run this again after every change, and after changing the password.
   ```bash
   npx wrangler pages deploy --project-name tinygallery --branch main
   ```
7. Open `https://<name>.pages.dev/admin`, log in, set the site name, create albums and upload.

To remove the GitHub icon from the footer, delete the `REPO_URL` line in `wrangler.toml` and deploy again.
If you changed the code, keep a source link instead (see [License](#license)).

### Updating an existing install

Pull the new code, apply any new file in `migrations/` once, then deploy. **Migration first, deploy second:**
the new code needs the new columns, and the old code keeps working on the migrated database in between.

```bash
npx wrangler d1 execute <database> --remote --file migrations/0006_storage_closing.sql
npx wrangler pages deploy --project-name <name> --branch main
```

- `0002_features.sql` adds ordering, favourites, folder passwords, expiry, view and download counts and the
  download switches.
- `0003_counts_trash.sql` adds stored photo counts (so pages no longer read every photo row, which used up the
  free plan's daily database reads on big galleries), the trash, "last opened" for folders and duplicate detection.
- `0004_favorites_index.sql` adds favourite indexes and a stored favourite count per folder (deleting photos and
  tapping hearts no longer read the whole favourites table).
- `0005_storage_days.sql` adds the daily storage record (each day's highest size), used by the optional billing
  and written by every upload. Apply it before deploying this version: uploads fail without it.
- `0006_storage_closing.sql` adds each day's closing size to that record (existing days get their highest size).
  The billing starts a month from it. Apply it before deploying this version: uploads, the recount and the
  Billing page fail without it. The version before it runs unchanged on the migrated database.

Apply them in order, each once. Back up first: `npx wrangler d1 export <database> --remote --output backup.sql`.

---

## Local development

```bash
echo "ADMIN_PASSWORD=pick-a-local-test-password" > .dev.vars
echo "IMG_URL=" >> .dev.vars   # local images come from the local bucket, not your live image domain
npx wrangler d1 execute tinygallery --local --file schema.sql
npx wrangler pages dev public
```

Wrangler simulates D1 and R2 on your machine (`.wrangler/`), so local uploads never touch Cloudflare.
`.dev.vars` and `.wrangler/` are git-ignored.

**Tests:** with the local server running (`npm run dev`), `npm test` runs about 130 checks. The first half needs
no server (`node scripts/test-lib.mjs` runs it alone; Node 22.13+): the real API code against an in-memory
database and a pretend bucket, for what a local server cannot show, such as a write that fails partway, a save
during a recount, 10,000 photos, and the number of database and bucket calls per request (the local server does
not enforce the free plan's limits). The second half calls the local server: access rules, passwords, expiry,
downloads switch, originals, favourites, uploads and duplicates, bulk move, delete and reorder, trash and restore,
recount, sessions. It refuses to run against anything but `127.0.0.1` or `localhost` and removes only what it
created.

---

## Costs and limits

**R2** (standard storage class) has no egress fees: views and downloads never cost bandwidth.

| | Free per month | After that |
|---|---|---|
| Storage | 10 GB | $0.015 per GB-month |
| Reads (Class B: each photo served from R2) | 10 million | $0.36 per million |
| Writes (Class A: 3 per uploaded photo, 1 per 1,000 files on a storage recount) | 1 million | $4.50 per million |

Originals take most of the space: a 24 MP JPEG is about 8 to 12 MB, so roughly 1,000 photos fit in 10 GB.
The edge cache keeps repeat views from reading R2 again.

**Pages Functions** (free plan): **100,000 requests a day** and 10 ms CPU per request. The limit is per Cloudflare
account, shared by all sites on it. Over it, every page and photo fails until 00:00 UTC (nothing is billed).
Workers Paid ($5/month) gives 10 million requests a month with no daily cutoff.

- **Without an image domain** every photo shown is one function request, so the free plan handles roughly 1,100
  visitors a day who each scroll through an album and open ten photos (about 90 requests each).
- **With an [image domain](#image-domain)** thumbnails and display copies cost no function requests: the same visit
  is about 2 to 3 requests (the page and its data), plus one per original opened at full size or downloaded.

Returning visitors cost little either way: photos stay in the browser cache for a year. **Uploads** cost about 3.1
requests per photo (see [Uploads](#uploads)): 1,000 photos in a day use about 3% of the daily limit.

**D1** free limits: 5 GB, 5 million rows read and 100,000 rows written a day. Photo counts are stored on each
album, so a page reads about one row per album plus the photos of the album shown; each album or folder view
writes one row (its view counter).

---

## Custom domain and moving accounts

Use your own domain (Pages project → Custom domains) **before** sharing many private links.
`*.pages.dev` names belong to one project in one account, so moving to another account would break every
shared `pages.dev` link. With your own domain, a move is:

1. In the new account create D1, R2 and the Pages project, set `ADMIN_PASSWORD`, deploy. Do not run `schema.sql`
   there: the database copy in step 3 brings the tables, and fails if they already exist.
2. Copy the photos: Cloudflare's R2 migration tool ("Super Slurper") or `rclone sync old:bucket new:bucket`.
   Keys stay the same, so the database needs no changes.
3. Pause uploads, copy the database (`wrangler d1 export ... --remote --output gallery.sql`, then
   `wrangler d1 execute ... --remote --file gallery.sql` in the new account), copy the latest photos again.
4. With an [image domain](#image-domain): set `IMG_URL = ""` in the new account's `wrangler.toml` while you
   test, so the test shows the new bucket's photos and not the old one's.
5. Test on the new `pages.dev` address, then move the custom domain. Move the image domain only once the photo
   copy is complete, then set `IMG_URL` again and deploy.

While the database is not copied yet, or after restoring an older database backup, **Recount** reports the
photos the database does not know as leftover files. Do not confirm removing them then. The automatic recount
never removes anything; that confirmation is the only way such files are removed.

Download names come from the database, so they survive copies that drop R2 metadata.

On the domain, set **Caching → Configuration → Browser Cache TTL** to **Respect Existing Headers**. Its default
(4 hours) replaces the site's own `no-cache` on `app.js`, `admin.js` and `style.css`, so after a deploy an open
admin page could keep running the old code for hours.

Once the custom domain works, send the old address there too: **Bulk Redirects** (account level) from
`<name>.pages.dev` to `https://gallery.example.com`, with "Subpath matching", "Preserve path suffix" and
"Preserve query string" on, so links already shared keep working. Leave "Include subdomains" off, so each
deployment's own preview address still opens. Browsers keep logins and choices per address, so after the move:

- log in to the admin again;
- visitors enter a folder's password again;
- a visitor's earlier favourites no longer show as theirs (they stay in the database, and the admin still sees them).

**Rate limiting** (Security rules → Rate limiting rules, one rule on the free plan) adds a layer in front of the
app's own login limit and stops a flood before it uses Function requests:
`(http.request.uri.path eq "/api/admin/login" or ends_with(http.request.uri.path, "/unlock"))`, 5 requests per
10 seconds per IP, block for 10 seconds. It covers your own domain only, not `pages.dev`.

### Image domain

Recommended once the site has visitors. Thumbnails and display copies then load straight from the R2 bucket on
its own subdomain, cached by Cloudflare, and **run no Function at all** (see [Costs and limits](#costs-and-limits)).
Originals and downloads still go through `/img`, which checks the download switch and counts downloads.

The subdomain must be on a domain in the same Cloudflare account as the bucket. Using a subdomain of the site's
domain (`img.example.com` next to `gallery.example.com`) keeps all rules in one place.

1. **R2 → your bucket → Settings → Custom Domains → Add**: `img.example.com`. In the same place, keep the
   `r2.dev` public URL **disabled** (it would bypass the rules below).
2. **Security rules → Custom rules** on the domain, action **Block**. A public bucket serves every file of a
   photo, also the original, so this keeps originals behind the download switch. It also blocks query strings
   (the site never adds one), so `?random` cannot skip the cache and read R2 again:
   ```
   (http.host eq "img.example.com" and ((not ends_with(http.request.uri.path, "/t") and not ends_with(http.request.uri.path, "/d")) or http.request.uri.query ne ""))
   ```
3. **Caching → Cache Rules**, for `http.host eq "img.example.com"`: **Eligible for cache**; Edge TTL "Ignore
   cache-control header and use this TTL", 1 year; under Status code TTL, "Greater than or equal" 400, 1 minute;
   Browser TTL "Respect origin TTL". The files have no extension, so Cloudflare would not cache them by default;
   they never change under a key, and new uploads tell browsers to keep them for a year. The short error TTL
   matters: without it, a photo that is briefly missing (a bucket move or restore still copying) stays broken in
   the cache for a year.
4. **Rules → Transform Rules → Response Header**, for the same host: set `X-Content-Type-Options: nosniff` and
   `Content-Security-Policy: default-src 'none'; sandbox`, as `/img` does.
5. Set `IMG_URL = "https://img.example.com"` in `wrangler.toml` and deploy. Check that a photo's address in the
   page starts with your image domain and that `https://img.example.com/<key>/o` answers 403.

Trade-off: the image domain's cache keeps a removed photo's thumbnail and display copy for up to a year. Only
someone who already has its random 20-character address can load it.

---

## Storage billing (optional)

For hosting a gallery for someone else and charging for its storage. Off unless `BILLING` is set in
`wrangler.toml`:

```toml
BILLING = '{"vat": 25.5, "timezone": "Europe/Helsinki", "rates": [{"from": "2026-11", "per_gb": 0.15}, {"from": "2027-01", "per_gb": 0.20}]}'
```

- **A month's fee:** the month's highest stored size, rounded up to a whole GB (1 GB = 1,000,000,000 bytes, so
  2.3 GB is billed as 3 GB), times that month's price per GB, plus VAT. Net and VAT are each rounded up to the
  cent. Example: 4.1 GB in a month at €0.15 is 5 GB × €0.15 = €0.75 + VAT 25.5% €0.20 = **€0.95**; at €0.20,
  €1.00 + €0.26 = **€1.26**.
- **Prices:** each rate applies from its month (`YYYY-MM`) until the next one, so a price change is one new line.
  `vat` is a percentage (0 for none).
- **What is measured:** the size of the photo files that are in an album or in the trash. The site keeps each
  day's highest and closing (last) size in the `storage_days` table. Each upload save adds its files' exact
  sizes (from the check it does anyway), and the admin page recounts the whole bucket once a day and after trash
  was removed for good, which is how deletes show. Files of uploads that were never saved are not counted.
- **Month to month:** a month starts from the closing size of the last recorded day before it, so a month with
  no uploads is billed at the size at its start, and photos removed for good on the last day of a month are not
  billed in the next one. (For that, the admin page has to stay open the few seconds the recount takes after
  the trash is emptied; the storage line shows "counting…".)
- **Trash** still counts until it is removed for good: 7 days after deleting, at the next visit to the admin page
  (up to 4,000 photos' worth per page load), or at once with **Delete now** or **Empty trash now**.
- Between removing trash and the recount that follows, the stored size is too high. It is marked as such and is
  not written to the daily record; an upload waits for that recount before its first save.
- Days are calendar days in `timezone`.
- **Where:** in the admin, **Storage used** links to the **Billing** page: one row per month (the current one
  "so far") with the highest size and its day, GB billed, price, net, VAT and total, and **Copy** for a line to
  paste into an invoice. Whoever has the admin password sees it.
- **Months before the record started** can be filled from Cloudflare's own figures (R2 → bucket → Metrics,
  "Average Storage", which keeps 31 days), for example the size on the last day of the month:
  `npx wrangler d1 execute <database> --remote --command "INSERT INTO storage_days (day, bytes) VALUES ('2026-11-30', 3380000000)"`.
- Each bucket is billed on its own: other projects' buckets on the same Cloudflare account do not count.

---

## Security and privacy

- **Admin login:** password compared via SHA-256 hashes in constant time; session is an HMAC-signed,
  `HttpOnly`, `Secure`, `SameSite=Strict` cookie valid for 30 days. The signing key is derived from the password,
  so **changing the password logs out every session**; **Log out on all devices** in the admin does the same without
  a new password (use it after losing a logged-in phone or laptop). 5 failed logins per IP lock that IP out for 15 minutes.
- **CSRF:** admin writes require a custom `x-admin` header that cross-site forms cannot send, on top of `SameSite`.
- **Private folders** are link-only unless you set a password: anyone who has the link can open it and forward it.
  Tokens are 12 random base62 characters (about 71 bits). Use **New link** to revoke, or an expiry date.
  Folder pages send `X-Robots-Tag: noindex` and `Referrer-Policy: no-referrer`.
- **Folder passwords** are stored as salted PBKDF2-SHA256 hashes (10,000 rounds, kept low to fit the free plan's
  10 ms CPU per request; fine for gallery passwords, not for account passwords). Each folder allows 5 wrong
  tries per IP in 15 minutes (the admin login: also 5 per IP). The unlock cookie is HMAC-signed and tied to the current password.
- **Downloads off** stops the buttons and the server refuses originals, but a determined visitor can still
  save the 2400 px display copy from the page. It is a courtesy, not copy protection.
- **Favourites** use a random id stored in the visitor's browser; there are no visitor accounts. A folder takes at most
  20,000 favourites in total and 1,000 per visitor, so a script with the link cannot fill the database. A pick
  writes one row; the visitor's earlier picks are rewritten only when their name changes.
- **Headers:** every page sends a Content-Security-Policy (scripts, styles and fonts from the site only; images
  also over HTTPS from other addresses, for the image domain) and refuses to be shown in frames on other sites
  (clickjacking).
- **Photo files** live under 20-character random keys, so they cannot be enumerated.
- **EXIF:** with **Remove GPS location** on (the default), JPEG originals lose their location before upload;
  all other metadata stays. With it off, originals are stored exactly as uploaded. Display and thumbnail
  copies never have EXIF. PNG and WebP originals are uploaded as they are.

---

## Known limitations

- **HEIC** (iPhone) photos upload only from Safari; other browsers cannot decode them. Export as JPEG first.
- One admin, no roles, no visitor accounts. Favourites live in one browser: someone who switches phones starts over.
- **Download all** on phones builds the ZIP in memory: very large albums can fail there (download in parts with the
  favourites filter, or use a computer).
- **Sort by date taken** works for JPEGs uploaded with this version or later (older uploads have no stored date).
- **Remove GPS location** covers JPEG; PNG and WebP rarely carry location and are uploaded unchanged.
- Pages Functions have no scheduled jobs, so the trash is emptied of old items when the admin page is opened.
- Storage used is recounted once a day (when the admin page opens) and after trash was removed for good, and
  grows with each upload. Deleting does not lower it: photos in the trash still take space.
- Sizes on the free plan (50 database and bucket calls per request). Reordering, moving, deleting and the trash
  are tested with 10,000 photos. The **storage recount** lists 1,000 files per call, so it stops working at
  about 45,000 files (15,000 photos): the storage line then says the count did not work, and the size is kept
  by the uploads alone. **Deleting a whole album** works up to about 8,000 photos (a trash item is one database
  value of at most 2 MB); for a bigger one, delete its photos first. Deleting 10,000 photos in one day also
  uses a large part of the 100,000 database row writes the free plan allows per day.

---

## Project structure

```
tinygallery/
├── wrangler.toml          Pages config: project name, D1 and R2 bindings, site name, footer link, image domain
├── schema.sql             D1 tables for a new install
├── migrations/            schema upgrades for existing installs (0002 to 0006)
├── package.json           npm run dev / npm test / npm run setup
├── scripts/setup.mjs      one-command setup on Cloudflare
├── scripts/test.mjs       API checks against the local server
├── scripts/test-lib.mjs   checks without a server: in-memory database, pretend bucket
├── functions/
│   ├── api/[[path]].js    JSON API (public + admin)
│   ├── img/[[path]].js    photo files from R2, edge-cached, downloads
│   ├── index.js           /        HTML + link-preview tags
│   ├── a/[[path]].js      /a/*     HTML + link-preview tags
│   └── f/[[path]].js      /f/*     HTML + link-preview tags
├── lib/
│   ├── data.js            page data and access rules (folders, passwords, expiry, downloads)
│   ├── og.js              Open Graph tags
│   ├── billing.js         optional monthly storage billing
│   ├── trash.js           trash: delete, restore, purge after 7 days
│   └── util.js            sessions, folder passwords, tokens, JSON helpers
└── public/
    ├── index.html, app.js     public pages
    ├── admin.html, admin.js   admin panel
    ├── style.css
    ├── fonts/                 Montserrat (SIL OFL)
    ├── vendor/                qrcode-generator (QR codes), client-zip (ZIP files), both MIT
    ├── _headers, _routes.json, robots.txt, 404.html
    └── favicon.ico            replace with your own icon
```

---

## Credits

- Font: [Montserrat](https://github.com/JulietaUla/Montserrat) by Julieta Ulanovsky and contributors,
  [SIL Open Font License](public/fonts/OFL.txt), via Fontsource.
- QR codes: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT.
  ZIP files: [client-zip](https://github.com/Touffy/client-zip) by David Junger, MIT.
- Demo photos from [Unsplash](https://unsplash.com/license) via [Lorem Picsum](https://picsum.photos), by
  Afroz Nawaf, Alan Haverty, Alejandro Escamilla, Aleks Dorohovich, Aleksandra Boguslawska, Ales Krivec, Anton
  Sulsky, Artur Pokusin, Bartosz Bąk, Ben Moore, Brooklyn Morgan, Carli Jean, Charlie Foster, Christopher
  Sardegna, Daniel Robert, Dogancan Ozturan, Dominik Martin, Dorothy Lin, Forrest Cavale, Georgia Dixon, Glen
  Carrie, Go Wild, Greg Shield, Griffin Keller, How-Soon Ngu, Jeff Sheldon, Jerry Adney, John French, Jon Eckert,
  Jonas Lavoie-Levesque, Juskteez Vu, Justin Leibow, Kelley Bozarth, Kenneth Thewissen, Lou Levit, Lucas Löf,
  Marta Pawlik, Martin Staněk, Milada Vigerova, Monika Majkowska, Nathalie Gouzée, Nicholas Swanson, Oisin
  Conolly, Pawel Kadysz, Philipp Henzler, Piotr Kwiatkowski, POR7O, Rula Sibai, Ruxandra Mateiu, Ryan Mcguire,
  Sebastian Kostrubala, Shane Colella, Shyamanta Baruah, Sonja Langford, Steven Spassov, Thomas Lefebvre, Tirza
  van Dijk, Topich, Vadim Sherbakov, Wellington Sanipe, Zugr and Zwaddi. The photos are not part of this
  repository.

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). You may use, change and host it, also for paid
client work. If you run a changed version where others can use it, you must offer them its source code under the
same license: point `REPO_URL` in `wrangler.toml` at your public copy and the footer links to it.

The bundled libraries in `public/vendor/` keep their own MIT licenses, and the fonts the SIL Open Font License.
