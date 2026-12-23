import {
	json, fail, notFound, randomToken, slugify,
	passwordMatches, sessionCookie, clearCookie, isAdmin,
	hashFolderPassword, folderPasswordMatches, folderCookie, tooManyAttempts, recordFailedAttempt,
} from '../../lib/util.js';

import { homeData, homeCoverPhotos, folderData, albumData, openFolder, siteName, imgBase, ALBUM_SQL, ALBUM_ORDER } from '../../lib/data.js';
import { billingConfig, billingMonths, dayOf } from '../../lib/billing.js';
import { TRASH_DAYS, trashPhotoStatements, trashAlbumStatements, restore, purge, filesOf } from '../../lib/trash.js';

const MB = 1024 * 1024;
const MAX_FAVORITES = 20000; // per folder, from all visitors together
const MAX_CLIENT_FAVORITES = 1000; // per visitor in one folder

export async function onRequest({ request, env, params, waitUntil }) {
	const path = (params.path || []).join('/');
	try {
		if (path.startsWith('admin/')) return await admin(path.slice(6), request, env, waitUntil);

		let m = path.match(/^f\/([A-Za-z0-9]{12})\/(unlock|favorites)$/);
		if (m && m[2] === 'unlock' && request.method === 'POST') return await unlockFolder(request, env, m[1]);
		if (m && m[2] === 'favorites') return await favorites(request, env, m[1]);
		if (request.method !== 'GET') return fail('Method not allowed', 405);

		if (path === 'home') return json(await homeData(env));
		m = path.match(/^f\/([A-Za-z0-9]{12})$/);
		if (m) {
			// The admin may preview folders behind a password or past their expiry date; their visits are not counted.
			const admin = await isAdmin(request, env);
			const data = await folderData(env, request, m[1], admin);
			if (data && !data.locked && !data.expired && !admin) {
				count(waitUntil, env, [['UPDATE folders SET views = views + 1, last_viewed_at = CURRENT_TIMESTAMP WHERE token = ?', m[1]]]);
			}
			return page(data);
		}
		m = path.match(/^album\/([a-z0-9-]{1,80})$/);
		if (m) {
			const token = new URL(request.url).searchParams.get('f');
			// The admin may preview hidden albums, folder albums without a link and albums of locked folders.
			const admin = await isAdmin(request, env);
			const data = await albumData(env, request, m[1], token, admin);
			if (data && !data.locked && !data.expired && !admin) {
				const counts = [['UPDATE albums SET views = views + 1 WHERE slug = ?', m[1]]];
				// An album opened straight from a folder link also counts as opening the folder.
				if (data.back !== '/') counts.push(['UPDATE folders SET last_viewed_at = CURRENT_TIMESTAMP WHERE token = ?', token]);
				count(waitUntil, env, counts);
			}
			return page(data);
		}
		return notFound();
	} catch (e) {
		console.error(e);
		return fail('Server error', 500);
	}
}

// Locked and expired folders answer with their own status, so the page can ask for the password or explain.
function page(data) {
	if (!data) return notFound();
	if (data.locked) return json(data, 401);
	if (data.expired) return json(data, 410);
	return json(data);
}

// View counters and "last opened", updated after the response. updates: [[sql, value], ...]
function count(waitUntil, env, updates) {
	waitUntil(env.DB.batch(updates.map(([sql, value]) => env.DB.prepare(sql).bind(value))));
}

/* Private folder visitors */

async function unlockFolder(request, env, token) {
	const open = await openFolder(env, request, token);
	if (!open) return notFound();
	if (open.status === 'expired') return json({ expired: true }, 410);
	// Counted per folder and IP: guests on one venue wifi or mobile network share an IP, and typos in one
	// folder should not lock them out of the others.
	const ip = `folder:${token}:${request.headers.get('cf-connecting-ip') || 'local'}`;
	if (await tooManyAttempts(env, ip)) return fail('Too many attempts. Try again in 15 minutes.', 429);
	const { password } = await request.json().catch(() => ({}));
	if (!(await folderPasswordOk(open.folder.password_hash, password))) {
		await recordFailedAttempt(env, ip);
		return fail('Wrong password', 401);
	}
	return json({ ok: true }, 200, { 'set-cookie': await folderCookie(env, open.folder) });
}

// Passwords are saved trimmed; one set before that may have kept a space at either end, so the typed text
// is also tried as typed (a second hash only when the visitor's input has spaces at the ends).
async function folderPasswordOk(stored, password) {
	if (typeof password !== 'string') return false;
	const trimmed = password.trim();
	return (await folderPasswordMatches(stored, trimmed)) || (trimmed !== password && (await folderPasswordMatches(stored, password)));
}

// Favourites: GET lists this client's photo keys, POST { client, key, on, name } sets one.
// client is a random id kept in the visitor's browser; name is optional so the photographer knows who picked what.
async function favorites(request, env, token) {
	const open = await openFolder(env, request, token);
	if (!open) return notFound();
	if (open.status !== 'ok') return fail('Not available', open.status === 'locked' ? 401 : 410);
	const folderId = open.folder.id;
	const validClient = c => typeof c === 'string' && /^[A-Za-z0-9]{16}$/.test(c);

	if (request.method === 'GET') {
		const client = new URL(request.url).searchParams.get('client');
		if (!validClient(client)) return json({ keys: [] });
		const { results } = await env.DB.prepare(`
			SELECT p.key FROM favorites v JOIN photos p ON p.id = v.photo_id
			WHERE v.folder_id = ? AND v.client = ?`).bind(folderId, client).all();
		return json({ keys: results.map(r => r.key) });
	}
	if (request.method !== 'POST') return fail('Method not allowed', 405);

	const { client, key, on, name } = await request.json().catch(() => ({}));
	if (!validClient(client)) return fail('Bad client id');
	// The photo must be in a visible album of this folder.
	const photo = await env.DB.prepare(`
		SELECT p.id FROM photos p JOIN albums a ON a.id = p.album_id
		WHERE p.key = ? AND a.folder_id = ? AND a.hidden = 0`).bind(String(key), folderId).first();
	if (!photo) return notFound();
	const who = typeof name === 'string' ? name.trim().slice(0, 60) || null : null;
	if (on) {
		// Anyone with the link can add favourites, so a folder has a ceiling against scripted spam. The folder total
		// is a stored count (kept by triggers) and the visitor's own count uses an index, so neither reads many rows.
		const { total, mine } = await env.DB.prepare(`SELECT
			(SELECT favorite_count FROM folders WHERE id = ?1) AS total,
			(SELECT COUNT(*) FROM favorites WHERE folder_id = ?1 AND client = ?2) AS mine`).bind(folderId, client).first();
		if (total >= MAX_FAVORITES) return fail('This folder has reached its limit of favourites', 429);
		if (mine >= MAX_CLIENT_FAVORITES) return fail(`You can pick up to ${MAX_CLIENT_FAVORITES} favourites`, 429);
		await env.DB.batch([
			env.DB.prepare('INSERT OR IGNORE INTO favorites (folder_id, photo_id, client, name) VALUES (?, ?, ?, ?)')
				.bind(folderId, photo.id, client, who),
			// The visitor's name on all their picks in this folder. Only rows that have another name are written:
			// without that, every pick rewrote all the earlier ones (300 picks were 45,000 row writes).
			env.DB.prepare('UPDATE favorites SET name = ?1 WHERE folder_id = ?2 AND client = ?3 AND ?1 IS NOT NULL AND name IS NOT ?1')
				.bind(who, folderId, client),
		]);
	} else {
		await env.DB.prepare('DELETE FROM favorites WHERE folder_id = ? AND photo_id = ? AND client = ?').bind(folderId, photo.id, client).run();
	}
	return json({ ok: true });
}

/* Admin */

async function admin(path, request, env, waitUntil) {
	const method = request.method;
	if (path === 'login' && method === 'POST') return login(request, env);
	if (path === 'logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': clearCookie });
	if (!(await isAdmin(request, env))) return fail('Not logged in', 401);
	// Cross-site forms cannot send custom headers, so this blocks CSRF on top of SameSite cookies.
	if (method !== 'GET' && request.headers.get('x-admin') !== '1') return fail('Bad request', 400);

	const [res, rawId, sub, extra] = path.split('/');
	const id = Number(rawId) || 0;

	if (res === 'upload' && method === 'PUT') return putFile(request, env, rawId, sub);

	if (res === 'state' && method === 'GET') {
		// The admin page loading is the moment to clear trash older than 7 days (no scheduled jobs on Pages).
		// Done before the state is read, so the answer already says the storage needs a recount.
		await purge(env).catch(e => console.error(e));
		return state(env);
	}
	// Up to 5 home cover photos; the home page shows one of them at random on each visit.
	if (res === 'home-covers' && method === 'PUT') {
		const { ids } = await request.json();
		if (!Array.isArray(ids) || ids.length > 5) return fail('Choose up to 5 cover photos');
		await setSetting(env, 'home_covers', JSON.stringify([...new Set(ids.map(Number).filter(Boolean))]));
		return json({ ok: true });
	}
	if (res === 'storage' && method === 'POST') return recountStorage(request, env);
	if (res === 'billing' && method === 'GET') return billing(env);
	// A new session epoch makes every admin cookie invalid, on all devices.
	if (res === 'logout-all' && method === 'POST') {
		await setSetting(env, 'session_epoch', randomToken(12));
		return json({ ok: true }, 200, { 'set-cookie': clearCookie });
	}
	// Shown on every cover, in the footer, tab titles and link previews.
	if (res === 'site-name' && method === 'PUT') {
		const { name } = await request.json();
		const value = typeof name === 'string' ? name.trim() : '';
		if (!value || value.length > 60) return fail('Site name must be 1 to 60 characters');
		await setSetting(env, 'site_name', value);
		return json({ ok: true });
	}
	// The admin page reads this before uploading; the GPS removal itself happens in the browser.
	if (res === 'strip-gps' && method === 'PUT') {
		const { on } = await request.json();
		await setSetting(env, 'strip_gps', on ? '1' : '0');
		return json({ ok: true });
	}
	// Text drawn on display copies of new uploads; empty turns it off. Drawn in the browser like the resizing.
	if (res === 'watermark' && method === 'PUT') {
		const { text } = await request.json();
		const value = typeof text === 'string' ? text.trim() : '';
		if (value.length > 60) return fail('Watermark text must be at most 60 characters');
		await setSetting(env, 'watermark', value);
		return json({ ok: true });
	}

	if (res === 'trash') {
		if (id && sub === 'restore' && method === 'POST') {
			const error = await restore(env, id);
			return error ? fail(error, 409) : json({ ok: true });
		}
		if (id && !sub && method === 'DELETE') return json(await purge(env, { ids: [id] }));
		// Empty the trash: one part per request when it is big; the admin page asks again while "left" is not 0.
		if (!rawId && method === 'DELETE') return json(await purge(env, { ids: 'all' }));
	}

	if (res === 'albums') {
		if (rawId === 'order' && method === 'PUT') return setOrder(request, env, 'albums', null);
		if (!id && method === 'POST') return createAlbum(request, env);
		if (id && !sub && method === 'GET') return getAlbum(env, id);
		if (id && !sub && method === 'PATCH') return updateAlbum(request, env, id);
		if (id && !sub && method === 'DELETE') return deleteAlbum(env, id);
		if (id && sub === 'order' && method === 'PUT') return setOrder(request, env, 'photos', id);
		if (id && sub === 'photos' && !extra && method === 'POST') return savePhotos(request, env, id);
	}
	if (res === 'photos' && rawId === 'delete' && method === 'POST') return deletePhotos(request, env);
	if (res === 'photos' && rawId === 'move' && method === 'POST') return movePhotos(request, env);

	if (res === 'folders') {
		if (!id && method === 'POST') return createFolder(request, env);
		if (id && sub === 'favorites' && method === 'GET') return folderFavorites(env, id);
		if (id && !sub && method === 'PATCH') return updateFolder(request, env, id);
		if (id && !sub && method === 'DELETE') return deleteFolder(env, id);
	}
	return notFound();
}

function setSetting(env, key, value) {
	return env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, value).run();
}

async function login(request, env) {
	if (!env.ADMIN_PASSWORD) return fail('The admin password is not set on the server yet.', 503);
	const ip = request.headers.get('cf-connecting-ip') || 'local';
	if (await tooManyAttempts(env, ip)) return fail('Too many attempts. Try again in 15 minutes.', 429);
	const body = await request.json().catch(() => ({}));
	if (!(await passwordMatches(env, body.password))) {
		await recordFailedAttempt(env, ip);
		return fail('Wrong password', 401);
	}
	return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env) });
}

async function state(env) {
	const [folders, albums, settings, photoCount, trash] = await Promise.all([
		// Never send password hashes to the browser, only whether one is set. cover_key: the chosen cover while
		// it is still in one of the folder's albums (same rule as the public page).
		env.DB.prepare(`SELECT f.id, f.token, f.title, f.cover_photo_id, f.expires_at, f.downloads_off, f.views, f.last_viewed_at,
				f.password_hash IS NOT NULL AS has_password,
				(SELECT p.key FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.id = f.cover_photo_id AND a.folder_id = f.id) AS cover_key,
				(SELECT COUNT(DISTINCT photo_id) FROM favorites v WHERE v.folder_id = f.id) AS favorites
			FROM folders f ORDER BY f.id DESC`).all(),
		env.DB.prepare(ALBUM_SQL + ALBUM_ORDER).all(),
		env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('storage', 'strip_gps', 'watermark')`).all(),
		env.DB.prepare('SELECT COALESCE(SUM(photo_count), 0) AS n FROM albums').first(),
		// Newest first, with the first photo for a thumbnail and the number of photos (not the whole rows).
		env.DB.prepare(`SELECT id, kind, title, deleted_at, json_extract(keys, '$[0]') AS key, json_array_length(keys) AS photos
			FROM trash ORDER BY deleted_at DESC, id DESC`).all(),
	]);
	const setting = k => settings.results.find(r => r.key === k)?.value;
	const storage = setting('storage') ? JSON.parse(setting('storage')) : null;
	return json({
		photographer: await siteName(env),
		img: imgBase(env),
		storage: storage?.checked ? { bytes: storage.bytes, checked: storage.checked } : null,
		// Not counted yet today, or files were removed since: the admin page then recounts, so each day has its
		// size for the billing.
		storageStale: storageIsStale(env, storage),
		billing: Boolean(billingConfig(env)),
		photoCount: photoCount.n,
		// Chosen home covers that are still in public albums, with keys so the picker can always show them.
		homeCovers: await homeCoverPhotos(env),
		// On unless the admin turned it off.
		stripGps: setting('strip_gps') !== '0',
		watermark: setting('watermark') || '',
		trash: trash.results,
		trashDays: TRASH_DAYS,
		folders: folders.results,
		// No photos here: the cover choosers load one album's photos when opened, so this stays small.
		albums: albums.results,
	});
}

/* Counted storage

The 'storage' setting is JSON: { bytes, checked, added, purges, stale }.
- bytes: the size of all photo files that are in an album or in the trash (plus any file in the bucket that is
  not named like a photo file). Files of uploads that are not saved yet, or never were, are not in it: a save
  adds its own files, so nothing is counted twice.
- checked: when the bucket was last counted (0: never).
- added: every byte saves have added, ever. A recount reads it when it starts and again when it writes, so a
  save that lands while the bucket is being listed is neither lost nor counted twice.
- purges: goes up each time trash is removed for good; stale: 1 from then until the next recount, because
  bytes is too high by the removed files. A stale size is never written to the daily record. */

const NEVER_COUNTED = '{"bytes":0,"checked":0,"added":0,"purges":0,"stale":1}';

// Whether the admin page should recount: never counted, trash removed since the last count, or not counted today.
const storageIsStale = (env, storage) => !storage?.checked || Boolean(storage.stale) || dayOf(env, storage.checked) !== dayOf(env);

// Writes the counted size into today's row of the daily record, unless it is stale: the day's highest size
// (a later, lower size the same day does not lower it) and its closing size (the latest one), which the next
// month starts from. Used after a recount and after each save, in the same batch.
const recordDayStatement = env => env.DB.prepare(`INSERT INTO storage_days (day, bytes, closing)
	SELECT ?1, b, b FROM (SELECT json_extract(value, '$.bytes') AS b FROM settings
		WHERE key = 'storage' AND json_extract(value, '$.checked') > 0 AND COALESCE(json_extract(value, '$.stale'), 0) = 0)
	WHERE true
	ON CONFLICT(day) DO UPDATE SET bytes = MAX(bytes, excluded.bytes), closing = excluded.closing`).bind(dayOf(env));

// POST storage: counts the bucket. Listing it is a paid (Class A) operation, 1 per 1,000 files, so it runs once
// a day from the admin page, after trash was removed, and on Recount. Body, all optional:
// { ifStale: true } answers the stored size without counting when it is still good (the admin page asks this
// before an upload); { clean: true } also removes leftover files.
//
// Leftovers are files of uploads that never finished (tab closed, connection lost): named like photo files,
// with a key that is neither in an album nor in the trash, and over a day old, so uploads running right now are
// left alone. Counting never removes anything: it reports them ({ leftover: { files, bytes } }), and only a
// second request with clean, sent after the admin confirmed, removes them. That request works the list out
// again itself. A database that is behind the bucket (restored from a backup, or not imported yet after a
// move) makes every newer photo look like a leftover, which is why a person has to see the number first.
//
// One request can list about 45,000 files (15,000 photos) within the free plan's 50 calls; beyond that the
// recount fails, the admin page says so, and the size is only kept by the saves.
async function recountStorage(request, env) {
	const { ifStale, clean } = await request.json().catch(() => ({}));
	if (ifStale) {
		const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'storage'").first();
		const storage = r ? JSON.parse(r.value) : null;
		if (!storageIsStale(env, storage)) return json({ bytes: storage.bytes, checked: storage.checked, fresh: true });
	}

	// One batch, so the keys and the counters are from the same moment: a photo being restored from the trash
	// at this instant is in one of the two lists, never in neither.
	const [, before, photos, trashed] = await env.DB.batch([
		env.DB.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('storage', '${NEVER_COUNTED}')`),
		env.DB.prepare("SELECT value FROM settings WHERE key = 'storage'"),
		env.DB.prepare('SELECT key FROM photos'),
		env.DB.prepare('SELECT j.value AS key FROM trash t, json_each(t.keys) j'),
	]);
	const start = JSON.parse(before.results[0].value);
	const known = new Set();
	for (const r of photos.results) known.add(r.key);
	for (const r of trashed.results) known.add(r.key);

	const dayAgo = Date.now() - 86400 * 1000;
	let bytes = 0;
	const leftover = { files: 0, bytes: 0 };
	const remove = [];
	let cursor;
	do {
		const page = await env.PHOTOS.list({ cursor, limit: 1000 });
		for (const obj of page.objects) {
			// Only files named like photo files can be leftovers: anything else in the bucket is counted and never touched.
			const m = obj.key.match(/^([A-Za-z0-9]{20})\/[tdo]$/);
			if (!m || known.has(m[1])) bytes += obj.size;
			else if (obj.uploaded.getTime() < dayAgo) {
				leftover.files++;
				leftover.bytes += obj.size;
				if (clean) remove.push(obj.key);
			}
		}
		cursor = page.truncated ? page.cursor : null;
	} while (cursor);
	for (let i = 0; i < remove.length; i += 1000) await env.PHOTOS.delete(remove.slice(i, i + 1000));

	// The new size is what was listed plus what saves added since the keys were read (their files were not in
	// "known", so the listing left them out). Trash removed meanwhile keeps the size stale.
	const [, , after] = await env.DB.batch([
		env.DB.prepare(`UPDATE settings SET value = json_set(value,
				'$.bytes', ?1 + COALESCE(json_extract(value, '$.added'), 0) - ?2,
				'$.checked', ?3,
				'$.stale', CASE WHEN COALESCE(json_extract(value, '$.purges'), 0) = ?4 THEN 0 ELSE 1 END)
			WHERE key = 'storage'`).bind(bytes, start.added || 0, Date.now(), start.purges || 0),
		recordDayStatement(env),
		env.DB.prepare("SELECT value FROM settings WHERE key = 'storage'"),
	]);
	const storage = JSON.parse(after.results[0].value);
	return json({ bytes: storage.bytes, checked: storage.checked, leftover, removed: remove.length });
}

// GET billing: one row per month, newest first (see lib/billing.js). Only when BILLING is set in wrangler.toml.
async function billing(env) {
	const config = billingConfig(env);
	if (!config) return notFound();
	const { results } = await env.DB.prepare('SELECT day, bytes, closing FROM storage_days ORDER BY day').all();
	return json({
		vat: config.vat,
		timezone: config.timezone,
		months: billingMonths(config, results, dayOf(env)),
	});
}

function cleanTitle(v) {
	const t = typeof v === 'string' ? v.trim() : '';
	return t && t.length <= 120 ? t : null;
}

function cleanDate(v) {
	return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

async function folderExists(env, folderId) {
	return folderId === null || !!(await env.DB.prepare('SELECT 1 FROM folders WHERE id = ?').bind(folderId).first());
}

// PUT { ids: [...] } in the new order: albums overall, or the photos of one album.
// Rows already in their place are not written, so a drag rewrites only the rows between its start and end.
// One statement for any number of rows: the ids go in as one JSON list, and json_each gives each its position.
async function setOrder(request, env, table, albumId) {
	const { ids } = await request.json();
	if (!Array.isArray(ids) || ids.length > 50000) return fail('Send ids');
	const list = JSON.stringify(ids.map(Number));
	await env.DB.prepare(`${PLACES} UPDATE ${table} SET sort = j.place + 1 FROM j
		WHERE ${table}.id = j.id AND ${table}.sort != j.place + 1${albumId ? ' AND album_id = ?2' : ''}`)
		.bind(list, ...(albumId ? [albumId] : [])).run();
	return json({ ok: true });
}

// The ids of a JSON list (?1) with their place in it, starting at 0. MATERIALIZED matters: SQLite then goes
// through the list once and finds each row by its id. Without it, it reads the whole list again for every row
// of the table (20,000 photos: 29 seconds instead of 27 ms).
const PLACES = 'WITH j(id, place) AS MATERIALIZED (SELECT value, key FROM json_each(?1))';

async function createAlbum(request, env) {
	const body = await request.json();
	const title = cleanTitle(body.title);
	if (!title) return fail('Album needs a title');
	const folderId = body.folder_id ? Number(body.folder_id) : null;
	if (!(await folderExists(env, folderId))) return fail('No such folder');

	const base = slugify(title);
	let slug = base;
	for (let i = 2; await env.DB.prepare('SELECT 1 FROM albums WHERE slug = ?').bind(slug).first(); i++) slug = `${base}-${i}`;

	// Two creates with the same title at once (a double click) can both find the address free: the second
	// one gets a random ending instead of failing.
	for (let i = 0; ; i++) {
		try {
			const r = await env.DB.prepare('INSERT INTO albums (slug, title, date, folder_id, hidden) VALUES (?, ?, ?, ?, ?)')
				.bind(slug, title, cleanDate(body.date), folderId, body.hidden ? 1 : 0).run();
			return json({ id: r.meta.last_row_id, slug });
		} catch (e) {
			if (!isUnique(e) || i >= 3) throw e;
			slug = `${base}-${randomToken(4).toLowerCase()}`;
		}
	}
}

const isUnique = e => /UNIQUE constraint/i.test(String(e?.message));

async function getAlbum(env, id) {
	const a = await env.DB.prepare(`${ALBUM_SQL} WHERE a.id = ?`).bind(id).first();
	if (!a) return notFound();
	const { results } = await env.DB.prepare(
		'SELECT id, key, name, w, h, taken_at, hash FROM photos WHERE album_id = ? ORDER BY sort, id').bind(id).all();
	return json({ album: a, photos: results });
}

async function updateAlbum(request, env, id) {
	const body = await request.json();
	const sets = [];
	const values = [];
	if ('title' in body) {
		const title = cleanTitle(body.title);
		if (!title) return fail('Album needs a title');
		sets.push('title = ?'); values.push(title);
	}
	if ('date' in body) { sets.push('date = ?'); values.push(cleanDate(body.date)); }
	const folderId = body.folder_id ? Number(body.folder_id) : null;
	if ('folder_id' in body) {
		if (!(await folderExists(env, folderId))) return fail('No such folder');
		sets.push('folder_id = ?'); values.push(folderId);
	}
	if ('hidden' in body) { sets.push('hidden = ?'); values.push(body.hidden ? 1 : 0); }
	if ('downloads_off' in body) { sets.push('downloads_off = ?'); values.push(body.downloads_off ? 1 : 0); }
	if ('cover_photo_id' in body) {
		const p = await env.DB.prepare('SELECT id FROM photos WHERE id = ? AND album_id = ?').bind(Number(body.cover_photo_id), id).first();
		if (!p) return fail('No such photo in this album');
		sets.push('cover_photo_id = ?'); values.push(p.id);
	}
	if (!sets.length) return fail('Nothing to change');
	const statements = [env.DB.prepare(`UPDATE albums SET ${sets.join(', ')} WHERE id = ?`).bind(...values, id)];
	// Favourites belong to the folder they were picked in: they go when the album moves elsewhere.
	if ('folder_id' in body) {
		statements.push(env.DB.prepare(`DELETE FROM favorites
			WHERE photo_id IN (SELECT id FROM photos WHERE album_id = ?) AND folder_id IS NOT ?`).bind(id, folderId));
	}
	await env.DB.batch(statements);
	return json({ ok: true });
}

// Deleted albums go to the trash with their photos; files are removed only when the trash is purged.
async function deleteAlbum(env, id) {
	let done;
	try {
		done = await env.DB.batch(trashAlbumStatements(env, id));
	} catch (e) {
		// A trash item is one database value of at most 2 MB: an album of about 8,000 photos.
		if (/too big|TOOBIG/i.test(String(e?.message))) {
			return fail('This album is too big to delete in one go. Delete its photos first (Select photos, Select all, Delete), then the album.', 413);
		}
		throw e;
	}
	return done[0].meta.changes ? json({ ok: true }) : notFound();
}

// The admin page sends big selections in parts of this many photos, with progress. Each part is one batch.
const PHOTOS_PER_REQUEST = 1000;

// POST { ids }: photos to the trash, one item each (from the album editor, one or many at a time).
async function deletePhotos(request, env) {
	const ids = await photoIds(request);
	if (!ids) return fail('Send photo ids');
	const done = await env.DB.batch(trashPhotoStatements(env, ids));
	// Counted by the trash items made: that table has no triggers that could add to the number.
	const deleted = done[0].meta.changes;
	return deleted ? json({ deleted }) : notFound();
}

// POST { ids, album_id }: photos to another album, at its end, in the order given.
// Covers that pointed at them are cleared, and favourites go when the photos leave their folder.
async function movePhotos(request, env) {
	const body = await request.clone().json();
	const ids = await photoIds(request);
	const target = await env.DB.prepare('SELECT id, folder_id FROM albums WHERE id = ?').bind(Number(body.album_id)).first();
	if (!ids || !target) return fail('Choose photos and an album');
	const { n } = await env.DB.prepare('SELECT COALESCE(MAX(sort), 0) AS n FROM photos WHERE album_id = ?').bind(target.id).first();
	const list = JSON.stringify(ids);
	const these = 'IN (SELECT value FROM json_each(?1))';
	await env.DB.batch([
		env.DB.prepare(`UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id ${these} AND id != ?2`).bind(list, target.id),
		env.DB.prepare(`DELETE FROM favorites WHERE photo_id ${these} AND folder_id IS NOT ?2`).bind(list, target.folder_id),
		// Each id's place in the list becomes its place after the album's last photo, so the order sent is kept.
		env.DB.prepare(`${PLACES} UPDATE photos SET album_id = ?2, sort = ?3 + j.place + 1 FROM j WHERE photos.id = j.id`)
			.bind(list, target.id, n),
	]);
	return json({ moved: ids.length });
}

async function photoIds(request) {
	const { ids } = await request.json().catch(() => ({}));
	if (!Array.isArray(ids) || !ids.length || ids.length > PHOTOS_PER_REQUEST) return null;
	const clean = [...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0))];
	return clean.length ? clean : null;
}

// Uploads go in two steps, so the function never reads the file bytes and stays far below the CPU limit:
// 1. putFile streams each file (t, d, o) straight into R2, under a random key the admin page makes itself,
// 2. savePhotos checks the files of up to SAVE_BATCH photos are there and adds them to the album in one request.
// The admin page makes the display and thumb JPEGs in the browser. Per photo that is 3 requests plus a share of
// one save, instead of a request each to get a key and to save it.

// The free plan allows 50 R2 and D1 calls per request. A save makes 3 R2 checks per photo plus 4 other calls
// (the session check, one read batch, one write batch, one delete), so 15 photos (49 calls) is the most one
// save can take.
const SAVE_BATCH = 15;

const MAX_SIZE = { t: 4 * MB, d: 15 * MB, o: 80 * MB };

// Raster photo formats only: an SVG "image" can carry script, and /img serves files from this site's address.
const PHOTO_TYPES = /^image\/(jpeg|png|webp|avif|gif|heic|heif)$/;

// SHA-256 of the chosen file, in hex, made in the browser.
const cleanHash = v => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null);

async function putFile(request, env, key, size) {
	if (!/^[A-Za-z0-9]{20}$/.test(key || '') || !(size in MAX_SIZE)) return notFound();
	// Never overwrite the files of a photo that is already in an album.
	if (await env.DB.prepare('SELECT 1 FROM photos WHERE key = ?').bind(key).first()) return fail('Key already used', 409);
	const type = request.headers.get('content-type') || '';
	const length = Number(request.headers.get('content-length'));
	if (!PHOTO_TYPES.test(type)) return fail('Send a photo (JPEG, PNG, WebP, AVIF, GIF or HEIC)');
	if (!(length > 0)) return fail('Missing file size', 411);
	if (length > MAX_SIZE[size]) return fail('File too large', 413);

	// Files never change under a key, so browsers and the image domain's cache may keep them for a year.
	const options = { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } };
	if (size === 'o') {
		const name = decodeURIComponent(request.headers.get('x-name') || '').slice(0, 200) || 'photo.jpg';
		options.customMetadata = { name };
	}
	await env.PHOTOS.put(`${key}/${size}`, request.body, options);
	return json({ ok: true });
}

// POST { photos: [{ key, w, h, taken_at, hash }, ...] }, at most SAVE_BATCH: checks each photo's three files and
// adds the complete ones to the album, in the order sent. Answers one result per photo, in the same order: the new
// photo, { key, duplicate: true } when the same file is already in the album (its uploaded files are removed), or
// { key, error }. A save sent twice (a retried request) answers the photos the first one added.
async function savePhotos(request, env, albumId) {
	const list = (await request.json().catch(() => ({}))).photos;
	if (!Array.isArray(list) || !list.length || list.length > SAVE_BATCH) {
		return fail(`Send 1 to ${SAVE_BATCH} photos at a time (reload the admin page if this keeps happening)`);
	}
	const items = list.map(p => ({
		key: typeof p?.key === 'string' && /^[A-Za-z0-9]{20}$/.test(p.key) ? p.key : null,
		w: Math.round(Number(p?.w)),
		h: Math.round(Number(p?.h)),
		taken: typeof p?.taken_at === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(p.taken_at) ? p.taken_at : null,
		hash: cleanHash(p?.hash),
	}));
	if (items.some(p => !p.key || !(p.w > 0 && p.h > 0))) return fail('Missing key or size');
	const keys = items.map(p => p.key);
	if (new Set(keys).size !== keys.length) return fail('The same key twice');

	// One read: the album, and rows that already use these keys or have these fingerprints in this album.
	const hashes = [...new Set(items.map(p => p.hash).filter(Boolean))];
	const marks = a => a.map(() => '?').join(', ');
	// Also the keys of these photos that are in the trash: a save repeated after its photo was deleted must not
	// add the photo a second time (the trash item would later remove the files under it).
	const [album, existing, trashed] = await env.DB.batch([
		env.DB.prepare('SELECT 1 AS ok FROM albums WHERE id = ?').bind(albumId),
		env.DB.prepare(`SELECT id, album_id, key, name, w, h, taken_at, hash FROM photos WHERE key IN (${marks(keys)})`
			+ (hashes.length ? ` OR (album_id = ? AND hash IN (${marks(hashes)}))` : ''))
			.bind(...keys, ...(hashes.length ? [albumId, ...hashes] : [])),
		env.DB.prepare(`SELECT j.value AS key FROM trash t, json_each(t.keys) j WHERE j.value IN (${marks(keys)})`).bind(...keys),
	]);
	if (!album.results.length) return notFound();
	const sameAlbum = r => Number(r.album_id) === Number(albumId);
	const byKey = new Map(existing.results.map(r => [r.key, r]));
	const inTrash = new Set(trashed.results.map(r => r.key));
	const inAlbum = new Set(existing.results.filter(r => sameAlbum(r) && r.hash).map(r => r.hash));
	const row = r => ({ id: r.id, key: r.key, name: r.name, w: r.w, h: r.h, taken_at: r.taken_at, hash: r.hash });

	const results = new Array(items.length);
	const remove = []; // uploaded files of photos that are not added
	const toCheck = [];
	items.forEach((p, i) => {
		const saved = byKey.get(p.key);
		if (saved) {
			// Already saved by an earlier try of this request; a key of another album is never touched (its files are that photo's).
			results[i] = sameAlbum(saved) ? row(saved) : { key: p.key, error: 'Key already used' };
		} else if (inTrash.has(p.key)) {
			// Its files belong to the photo in the trash: left alone, so it can still be restored.
			results[i] = { key: p.key, error: 'This photo was deleted meanwhile; restore it from the trash' };
		} else if (p.hash && inAlbum.has(p.hash)) {
			// Another tab or device added the same file meanwhile (the admin page skips the ones it knows about).
			results[i] = { key: p.key, duplicate: true };
			remove.push(...filesOf(p.key));
		} else {
			if (p.hash) inAlbum.add(p.hash); // the same file twice in one save: the first one counts
			toCheck.push(i);
		}
	});

	const heads = await Promise.all(toCheck.map(i => Promise.all(filesOf(items[i].key).map(f => env.PHOTOS.head(f)))));
	const adds = [];
	let addedBytes = 0;
	toCheck.forEach((i, n) => {
		if (heads[n].some(x => !x)) {
			results[i] = { key: items[i].key, error: 'Upload incomplete, try again' };
			remove.push(...filesOf(items[i].key));
		} else {
			adds.push({ i, name: heads[n][2].customMetadata?.name || 'photo.jpg' });
			addedBytes += heads[n].reduce((sum, h) => sum + h.size, 0);
		}
	});

	if (adds.length) {
		// One write batch, in order: each photo goes after the album's last one. The same batch adds the new
		// files' sizes to the counted storage and writes it into today's row for the billing (see "Counted storage").
		let done;
		try {
			done = await env.DB.batch([
				...adds.map(({ i, name }) => {
					const p = items[i];
					return env.DB.prepare(`INSERT INTO photos (album_id, key, name, w, h, taken_at, hash, sort)
						VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM photos WHERE album_id = ?))`)
						.bind(albumId, p.key, name, p.w, p.h, p.taken, p.hash, albumId);
				}),
				env.DB.prepare(`UPDATE settings SET value = json_set(value, '$.bytes', json_extract(value, '$.bytes') + ?1,
						'$.added', COALESCE(json_extract(value, '$.added'), 0) + ?1)
					WHERE key = 'storage'`).bind(addedBytes),
				recordDayStatement(env),
			]);
		} catch (e) {
			if (!isUnique(e)) throw e;
			return fail('These photos were saved by another request at the same time; reload the page', 409);
		}
		adds.forEach(({ i, name }, n) => {
			const p = items[i];
			results[i] = { id: done[n].meta.last_row_id, key: p.key, name, w: p.w, h: p.h, taken_at: p.taken, hash: p.hash };
		});
	}
	if (remove.length) await env.PHOTOS.delete(remove);
	return json({ photos: results });
}

async function createFolder(request, env) {
	const title = cleanTitle((await request.json()).title);
	if (!title) return fail('Folder needs a name');
	const token = randomToken(12);
	const r = await env.DB.prepare('INSERT INTO folders (token, title) VALUES (?, ?)').bind(token, title).run();
	return json({ id: r.meta.last_row_id, token });
}

async function updateFolder(request, env, id) {
	const body = await request.json();
	if (!(await env.DB.prepare('SELECT 1 FROM folders WHERE id = ?').bind(id).first())) return notFound();
	const sets = [];
	const values = [];
	if ('title' in body) {
		const title = cleanTitle(body.title);
		if (!title) return fail('Folder needs a name');
		sets.push('title = ?'); values.push(title);
	}
	if ('cover_photo_id' in body) { sets.push('cover_photo_id = ?'); values.push(Number(body.cover_photo_id) || null); }
	// password: a string sets it, null removes it. A new password locks out everyone who unlocked the old one.
	if ('password' in body) {
		if (body.password === null) {
			sets.push('password_hash = NULL');
		} else {
			// Trimmed, so a space copied along with the password does not lock clients out.
			const pw = typeof body.password === 'string' ? body.password.trim() : '';
			if (pw.length < 4 || pw.length > 100) return fail('Password must be 4 to 100 characters');
			sets.push('password_hash = ?'); values.push(await hashFolderPassword(pw));
		}
	}
	// expires_at: the last day the link works (YYYY-MM-DD), or null for no expiry.
	if ('expires_at' in body) { sets.push('expires_at = ?'); values.push(cleanDate(body.expires_at)); }
	if ('downloads_off' in body) { sets.push('downloads_off = ?'); values.push(body.downloads_off ? 1 : 0); }
	// A new token makes the old link stop working.
	if (body.relink) { sets.push('token = ?'); values.push(randomToken(12)); }
	if (sets.length) await env.DB.prepare(`UPDATE folders SET ${sets.join(', ')} WHERE id = ?`).bind(...values, id).run();
	return json({ ok: true });
}

// Favourites of a folder, one row per photo with who picked it, in album and photo order.
async function folderFavorites(env, id) {
	const { results } = await env.DB.prepare(`
		SELECT p.id, p.key, p.name, a.title AS album, GROUP_CONCAT(COALESCE(v.name, 'Anonymous'), ', ') AS clients,
			COUNT(*) AS picks
		FROM favorites v JOIN photos p ON p.id = v.photo_id JOIN albums a ON a.id = p.album_id
		WHERE v.folder_id = ?
		GROUP BY p.id ORDER BY a.sort, a.date DESC, a.id DESC, p.sort, p.id`).bind(id).all();
	return json({ photos: results });
}

// Albums of a deleted folder become hidden, never public, so nothing private leaks onto the home page.
async function deleteFolder(env, id) {
	await env.DB.batch([
		env.DB.prepare('UPDATE albums SET folder_id = NULL, hidden = 1 WHERE folder_id = ?').bind(id),
		env.DB.prepare('DELETE FROM favorites WHERE folder_id = ?').bind(id),
		env.DB.prepare('DELETE FROM folders WHERE id = ?').bind(id),
	]);
	return json({ ok: true });
}
