// Checks that need no server: the real API and lib code run here against the real schema in an in-memory
// SQLite database (Node's own, node:sqlite, Node 22.13 or later) and a pretend R2 bucket. This reaches what the
// local server cannot: a database write that fails partway, a save landing in the middle of a recount, files
// that are days old, 10,000 photos, and the number of database and bucket calls each request makes (the free
// plan allows 50; the local server does not enforce it).
// Run alone with `node scripts/test-lib.mjs`, or as the first part of `npm test`.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { onRequest } from '../functions/api/[[path]].js';
import { onRequestGet as image } from '../functions/img/[[path]].js';
import { restore, purge, filesOf, TRASH_DAYS } from '../lib/trash.js';
import { billingMonths } from '../lib/billing.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const DAY = 86400 * 1000;
const CALLS = 50; // database and bucket calls one request may make on the free plan

// D1 as the code uses it (prepare, bind, first, all, run, batch), on top of node:sqlite. A batch is one
// transaction, as in D1. calls: database calls made; changed(pattern): rows changed by statements matching it;
// failOn: a function that makes a matching statement fail, to stop a batch partway.
function fakeD1(db) {
	const d1 = { calls: 0, log: [], failOn: null };
	const exec = (sql, args) => {
		if (d1.failOn?.(sql)) throw new Error('D1_ERROR: made to fail by the test');
		const st = db.prepare(sql);
		const reads = /^\s*SELECT\b/i.test(sql) || (/^\s*WITH\b/i.test(sql) && !/\b(UPDATE|INSERT|DELETE)\b/.test(sql));
		if (reads) return { results: st.all(...args).map(r => ({ ...r })), meta: { changes: 0 } };
		const r = st.run(...args);
		d1.log.push({ sql, changes: Number(r.changes) });
		return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
	};
	d1.prepare = sql => {
		let args = [];
		const st = {
			sql,
			bind: (...a) => { args = a.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)); return st; },
			go: () => exec(sql, args),
			first: async () => { d1.calls++; return exec(sql, args).results[0] ?? null; },
			all: async () => { d1.calls++; return exec(sql, args); },
			run: async () => { d1.calls++; return exec(sql, args); },
		};
		return st;
	};
	d1.batch = async statements => {
		d1.calls++;
		db.exec('BEGIN');
		try {
			const out = statements.map(s => s.go());
			db.exec('COMMIT');
			return out;
		} catch (e) {
			db.exec('ROLLBACK');
			throw e;
		}
	};
	d1.changed = pattern => d1.log.filter(l => pattern.test(l.sql)).reduce((n, l) => n + l.changes, 0);
	return d1;
}

// An R2 bucket: a map of key to { size, uploaded, customMetadata }. onList runs before each list call.
function fakeR2() {
	const files = new Map();
	const r2 = { files, calls: 0, onList: null };
	r2.add = (key, size = 100, age = 0) => files.set(key, { key, size, uploaded: new Date(Date.now() - age), customMetadata: { name: 'photo.jpg' } });
	r2.addPhoto = (key, size = 100, age = 0) => filesOf(key).forEach(f => r2.add(f, size, age));
	r2.has = key => filesOf(key).every(f => files.has(f));
	r2.head = async key => { r2.calls++; return files.get(key) ?? null; };
	r2.delete = async keys => { r2.calls++; for (const k of [].concat(keys)) files.delete(k); };
	r2.list = async ({ cursor, limit = 1000 } = {}) => {
		r2.calls++;
		await r2.onList?.();
		const keys = [...files.keys()].sort();
		const from = cursor ? Number(cursor) : 0;
		const objects = keys.slice(from, from + limit).map(k => files.get(k)).filter(Boolean);
		const truncated = from + limit < keys.length;
		return { objects, truncated, cursor: truncated ? String(from + limit) : undefined };
	};
	return r2;
}

let keyCount = 0;
const newKey = () => `k${String(++keyCount).padStart(19, '0')}`;

export async function runLibChecks(check) {
	let sqlite;
	try {
		sqlite = await import('node:sqlite');
	} catch {
		console.log('  (skipped: these checks need Node 22.13 or later for node:sqlite)');
		return;
	}

	// A gallery in memory, with the admin logged in. req() answers { status, data, calls }.
	async function gallery() {
		const db = new sqlite.DatabaseSync(':memory:');
		db.exec(SCHEMA);
		const env = { DB: fakeD1(db), PHOTOS: fakeR2(), ADMIN_PASSWORD: 'test', PHOTOGRAPHER: 'Test' };
		const g = { db, env, d1: env.DB, r2: env.PHOTOS, cookie: '' };
		g.req = async (path, { method = 'GET', body, cookie = g.cookie } = {}) => {
			const before = env.DB.calls + env.PHOTOS.calls;
			const request = new Request(`https://test.local/api/${path}`, {
				method,
				headers: { cookie, 'x-admin': '1', 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const res = await onRequest({ request, env, params: { path: path.split('?')[0].split('/') }, waitUntil: p => p?.catch?.(() => {}) });
			if (res.headers.get('set-cookie')) g.cookie = res.headers.get('set-cookie').split(';')[0];
			return { status: res.status, data: await res.json().catch(() => null), calls: env.DB.calls + env.PHOTOS.calls - before };
		};
		g.one = (sql, ...args) => db.prepare(sql).get(...args);
		g.all = (sql, ...args) => db.prepare(sql).all(...args);
		// An album with n photos put straight into the database, their files in the bucket.
		g.album = (title, n, { folder = null, hidden = 0, size = 100, age = 2 * DAY } = {}) => {
			const id = Number(db.prepare('INSERT INTO albums (slug, title, folder_id, hidden) VALUES (?, ?, ?, ?)')
				.run(title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title, folder, hidden).lastInsertRowid);
			const add = db.prepare('INSERT INTO photos (album_id, key, name, w, h, sort, hash) VALUES (?, ?, ?, 3, 2, ?, ?)');
			db.exec('BEGIN');
			for (let i = 1; i <= n; i++) {
				const key = newKey();
				add.run(id, key, `p${i}.jpg`, i, null);
				g.r2.addPhoto(key, size, age);
			}
			db.exec('COMMIT');
			return id;
		};
		g.ids = albumId => g.all('SELECT id FROM photos WHERE album_id = ? ORDER BY sort, id', albumId).map(r => r.id);
		g.keys = albumId => g.all('SELECT key FROM photos WHERE album_id = ? ORDER BY sort, id', albumId).map(r => r.key);
		g.storage = () => JSON.parse(g.one("SELECT value FROM settings WHERE key = 'storage'")?.value || 'null');
		await g.req('admin/login', { method: 'POST', body: { password: 'test' } });
		return g;
	}

	console.log('Billing: a month starts from the closing size');
	{
		const cfg = { vat: 25.5, rates: [{ from: '2026-11', per_gb: 0.15 }, { from: '2027-01', per_gb: 0.2 }] };
		// 30 Dec: 5.2 GB in the morning, 3.7 GB after the trash was emptied. January never goes above 3.9 GB.
		const days = [{ day: '2026-12-30', bytes: 5.2e9, closing: 3.7e9 }, { day: '2027-01-02', bytes: 3.9e9, closing: 3.9e9 }];
		const month = (rows, m) => rows.find(r => r.month === m);
		const jan = month(billingMonths(cfg, days, '2027-01-25'), '2027-01');
		check('January is billed on its own 3.9 GB, not December\'s 5.2 GB', jan.gb === 4 && jan.total === 101 && !jan.peak.carried, JSON.stringify(jan));
		check('December keeps its highest size', month(billingMonths(cfg, days, '2027-01-25'), '2026-12').gb === 6);
		const quiet = month(billingMonths(cfg, days.slice(0, 1), '2027-01-25'), '2027-01');
		check('a month with no record starts from the closing size', quiet.peak.carried && quiet.peak.bytes === 3.7e9 && quiet.gb === 4, JSON.stringify(quiet));
		const old = month(billingMonths(cfg, [{ day: '2026-12-30', bytes: 5.2e9, closing: null }], '2027-01-25'), '2027-01');
		check('a row without a closing size falls back to its highest', old.peak.carried && old.gb === 6);
	}

	console.log('\nFavourites: rows written');
	{
		const g = await gallery();
		const folder = (await g.req('admin/folders', { method: 'POST', body: { title: 'F' } })).data;
		const album = g.album('Fav', 40, { folder: folder.id });
		const keys = g.keys(album);
		const client = 'c'.repeat(16);
		const pick = (key, name) => g.req(`f/${folder.token}/favorites`, { method: 'POST', body: { client, key, on: true, name } });
		for (const key of keys.slice(0, 30)) await pick(key, 'Anna');
		const rewritten = g.d1.changed(/UPDATE favorites SET name/);
		check('30 picks with the same name rewrite no earlier pick', rewritten === 0, `${rewritten} rows`);
		check('all 30 picks saved with the name', g.one("SELECT COUNT(*) AS n FROM favorites WHERE name = 'Anna'").n === 30);
		await pick(keys[30], 'Anna B');
		check('a new name is written to the earlier picks once', g.d1.changed(/UPDATE favorites SET name/) === 30
			&& g.one("SELECT COUNT(*) AS n FROM favorites WHERE name = 'Anna B'").n === 31);
		await g.req(`f/${folder.token}/favorites`, { method: 'POST', body: { client, key: keys[31], on: true, name: null } });
		check('a pick without a name keeps the earlier names', g.one("SELECT COUNT(*) AS n FROM favorites WHERE name = 'Anna B'").n === 31);
	}

	console.log('\nTrash: restore and purge');
	{
		const g = await gallery();
		const album = g.album('Wedding', 6);
		const keys = g.keys(album);
		const cover = g.ids(album)[2];
		g.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(cover, album);
		check('album goes to the trash', (await g.req(`admin/albums/${album}`, { method: 'DELETE' })).status === 200
			&& g.one('SELECT COUNT(*) AS n FROM photos').n === 0);
		const item = g.one('SELECT id, data, keys FROM trash');
		const data = JSON.parse(item.data);
		check('trash item holds the album, its photos in order and the cover',
			data.album.id === album && data.photos.length === 6 && data.photos[0].key === keys[0] && data.cover_key === keys[2]
			&& item.keys === JSON.stringify(keys), item.data.slice(0, 200));

		// The restore's last statement fails: everything it did before must be undone.
		g.d1.failOn = sql => /^DELETE FROM trash/.test(sql);
		const logError = console.error;
		console.error = () => {}; // the API logs the error it answers with 500
		const failed = await g.req(`admin/trash/${item.id}/restore`, { method: 'POST' });
		console.error = logError;
		g.d1.failOn = null;
		check('a restore that fails changes nothing', failed.status === 500 && g.one('SELECT COUNT(*) AS n FROM albums').n === 0
			&& g.one('SELECT COUNT(*) AS n FROM photos').n === 0 && g.one('SELECT COUNT(*) AS n FROM trash').n === 1);
		const again = await g.req(`admin/trash/${item.id}/restore`, { method: 'POST' });
		const back = g.one('SELECT * FROM albums');
		check('the second restore brings back one album with all photos',
			again.status === 200 && g.one('SELECT COUNT(*) AS n FROM albums').n === 1 && back.id === album && back.slug === 'wedding'
			&& back.photo_count === 6 && back.cover_photo_id === cover && g.keys(album).join() === keys.join()
			&& g.one('SELECT COUNT(*) AS n FROM trash').n === 0, JSON.stringify(back));
		check('restore is one batch within the call limit', again.calls <= 6, `${again.calls} calls`);

		// The state an older version could leave: the album and some photos are back, the trash item is still there.
		await g.req(`admin/albums/${album}`, { method: 'DELETE' });
		const left = g.one('SELECT id FROM trash').id;
		g.db.prepare("INSERT INTO albums (id, slug, title) VALUES (?, 'wedding', 'Wedding')").run(album);
		for (const key of keys.slice(0, 4)) g.db.prepare("INSERT INTO photos (album_id, key, name, w, h) VALUES (?, ?, 'x.jpg', 3, 2)").run(album, key);
		const purged = await purge(g.env, { ids: [left] });
		check('purge keeps the files of photos that are in an album', keys.slice(0, 4).every(k => g.r2.has(k)), `${g.r2.files.size} files`);
		check('purge removes the other files and the trash item',
			purged.removed === 1 && purged.left === 0 && keys.slice(4).every(k => !filesOf(k).some(f => g.r2.files.has(f))));

		// The same state again, this time restored instead of purged.
		const g2 = await gallery();
		const a2 = g2.album('Party', 5);
		const k2 = g2.keys(a2);
		await g2.req(`admin/albums/${a2}`, { method: 'DELETE' });
		g2.db.prepare("INSERT INTO albums (id, slug, title) VALUES (?, 'party', 'Party')").run(a2);
		for (const key of k2.slice(0, 2)) g2.db.prepare("INSERT INTO photos (album_id, key, name, w, h) VALUES (?, ?, 'x.jpg', 3, 2)").run(a2, key);
		check('restoring a half-restored album completes it', (await restore(g2.env, g2.one('SELECT id FROM trash').id)) === null
			&& g2.one('SELECT COUNT(*) AS n FROM albums').n === 1 && g2.one('SELECT photo_count AS n FROM albums').n === 5
			&& g2.one('SELECT COUNT(DISTINCT key) AS n FROM photos').n === 5 && g2.one('SELECT COUNT(*) AS n FROM trash').n === 0);

		// Old photo ids taken meanwhile: every photo still comes back.
		const g3 = await gallery();
		const a3 = g3.album('Ids', 4);
		const k3 = g3.keys(a3);
		await g3.req(`admin/albums/${a3}`, { method: 'DELETE' });
		const other = g3.album('Other', 3); // takes photo ids 1 to 3 and the album id
		check('restore with ids taken keeps every photo', (await restore(g3.env, g3.one('SELECT id FROM trash').id)) === null
			&& g3.one("SELECT photo_count AS n FROM albums WHERE slug = 'ids'").n === 4
			&& g3.one('SELECT photo_count AS n FROM albums WHERE id = ?', other).n === 3
			&& k3.every(k => g3.one('SELECT 1 AS ok FROM photos WHERE key = ?', k)));

		// A photo: deleted, its save repeated (a retried request arriving late), then restored.
		const g4 = await gallery();
		const a4 = g4.album('Retry', 2);
		const [p1] = g4.ids(a4);
		const [key1] = g4.keys(a4);
		await g4.req('admin/photos/delete', { method: 'POST', body: { ids: [p1] } });
		const retry = await g4.req(`admin/albums/${a4}/photos`, { method: 'POST', body: { photos: [{ key: key1, w: 3, h: 2 }] } });
		check('a save repeated after its photo was deleted adds nothing',
			Boolean(retry.data?.photos?.[0]?.error) && g4.one('SELECT COUNT(*) AS n FROM photos').n === 1 && g4.r2.has(key1), JSON.stringify(retry.data));
		const t4 = g4.one('SELECT id FROM trash').id;
		check('a photo restores with its old id', (await g4.req(`admin/trash/${t4}/restore`, { method: 'POST' })).status === 200
			&& g4.one('SELECT id FROM photos WHERE key = ?', key1).id === p1 && g4.one('SELECT photo_count AS n FROM albums').n === 2);
	}

	console.log('\nStorage: recount, leftovers and the daily record');
	{
		const g = await gallery();
		const album = g.album('Count', 10, { size: 1000 }); // 30 files, 30,000 bytes
		const old = newKey();
		const young = newKey();
		g.r2.addPhoto(old, 500, 2 * DAY); // an upload that never finished, two days ago
		g.r2.addPhoto(young, 500, 60000); // an upload running right now
		g.r2.add('notes.txt', 7); // not a photo file
		const state = async () => (await g.req('admin/state')).data;
		check('never counted: the admin page should recount', (await state()).storageStale === true && (await state()).storage === null);

		const first = await g.req('admin/storage', { method: 'POST', body: {} });
		check('recount counts photos in albums and other files, not uploads that are not saved',
			first.data?.bytes === 30007, JSON.stringify(first.data));
		check('recount reports leftovers and removes nothing by itself',
			first.data.leftover.files === 3 && first.data.leftover.bytes === 1500 && first.data.removed === 0 && g.r2.has(old) && g.r2.has(young));
		check('recount clears the stale flag', (await state()).storageStale === false);
		const today = g.one('SELECT * FROM storage_days');
		check('recount writes today\'s highest and closing size', today.bytes === 30007 && today.closing === 30007, JSON.stringify(today));
		const skip = await g.req('admin/storage', { method: 'POST', body: { ifStale: true } });
		check('a count that is still good is not repeated', skip.data?.fresh === true && skip.calls <= 3, `${skip.calls} calls`);

		const cleaned = await g.req('admin/storage', { method: 'POST', body: { clean: true } });
		check('the confirmed second request removes old leftovers only',
			cleaned.data.removed === 3 && !g.r2.files.has(`${old}/o`) && g.r2.has(young) && g.r2.files.has('notes.txt') && cleaned.data.bytes === 30007);
		check('files of photos in albums are untouched', g.keys(album).every(k => g.r2.has(k)));

		// A save while the bucket is being listed: its files are there but its key was not known when the
		// recount started.
		const late = newKey();
		g.r2.addPhoto(late, 2000, 1000);
		let saved = null;
		g.r2.onList = async () => {
			g.r2.onList = null;
			saved = await g.req(`admin/albums/${album}/photos`, { method: 'POST', body: { photos: [{ key: late, w: 3, h: 2 }] } });
		};
		const during = await g.req('admin/storage', { method: 'POST', body: {} });
		check('a save during a recount is counted once', saved?.data?.photos?.[0]?.id > 0 && during.data.bytes === 36007, `${during.data.bytes}`);
		check('the next recount agrees', (await g.req('admin/storage', { method: 'POST', body: {} })).data.bytes === 36007);

		// A save after the recount adds its own files, and the young upload from above is now saved.
		const add = await g.req(`admin/albums/${album}/photos`, { method: 'POST', body: { photos: [{ key: young, w: 3, h: 2 }] } });
		check('a save adds its files to the counted size', add.status === 200 && g.storage().bytes === 37507 && add.calls <= 8, `${g.storage().bytes}`);
		check('and to today\'s record', g.one('SELECT * FROM storage_days').closing === 37507);

		// Deleting keeps the size (trash still counts); removing the trash makes it stale until a recount.
		const [gone] = g.ids(album);
		await g.req('admin/photos/delete', { method: 'POST', body: { ids: [gone] } });
		check('trash still counts', (await g.req('admin/storage', { method: 'POST', body: {} })).data.bytes === 37507);
		const trashId = g.one('SELECT id FROM trash').id;
		await g.req(`admin/trash/${trashId}`, { method: 'DELETE' });
		check('removing trash for good makes the size stale', g.storage().stale === 1 && (await state()).storageStale === true);
		const another = newKey();
		g.r2.addPhoto(another, 100, 1000);
		await g.req(`admin/albums/${album}/photos`, { method: 'POST', body: { photos: [{ key: another, w: 3, h: 2 }] } });
		check('a stale size is not written to the daily record', g.one('SELECT * FROM storage_days').closing === 37507, JSON.stringify(g.one('SELECT * FROM storage_days')));
		const after = await g.req('admin/storage', { method: 'POST', body: { ifStale: true } });
		const row = g.one('SELECT * FROM storage_days');
		check('the recount lowers the closing size and keeps the day\'s highest',
			after.data.bytes === 34807 && !after.data.fresh && row.closing === 34807 && row.bytes === 37507, JSON.stringify(row));

		// Trash removed while a recount is listing: the result may include the removed files, so it stays stale.
		const [gone2] = g.ids(album);
		await g.req('admin/photos/delete', { method: 'POST', body: { ids: [gone2] } });
		g.r2.onList = async () => {
			g.r2.onList = null;
			await purge(g.env, { ids: 'all' });
		};
		await g.req('admin/storage', { method: 'POST', body: {} });
		check('trash removed during a recount leaves the size stale', g.storage().stale === 1 && g.one('SELECT * FROM storage_days').closing === 34807);
		check('and the recount after that is good again', (await g.req('admin/storage', { method: 'POST', body: {} })).data.bytes === 31807 && g.storage().stale === 0);

		// Installs from before the counters: the setting has only bytes and checked.
		g.db.prepare("UPDATE settings SET value = ? WHERE key = 'storage'").run(JSON.stringify({ bytes: 5, checked: Date.now() }));
		const k5 = newKey();
		g.r2.addPhoto(k5, 100, 1000);
		await g.req(`admin/albums/${album}/photos`, { method: 'POST', body: { photos: [{ key: k5, w: 3, h: 2 }] } });
		check('an old storage setting still works', g.storage().bytes === 305 && (await state()).storageStale === false
			&& (await g.req('admin/storage', { method: 'POST', body: {} })).data.bytes === 32107);
	}

	console.log('\nOriginals of hidden albums and expired folders');
	{
		const g = await gallery();
		const folder = (await g.req('admin/folders', { method: 'POST', body: { title: 'F' } })).data;
		const keyOf = id => g.keys(id)[0];
		const open = keyOf(g.album('Open', 1));
		const hidden = keyOf(g.album('Hidden', 1, { hidden: 1 }));
		const inFolder = keyOf(g.album('In folder', 1, { folder: folder.id }));
		g.r2.get = async key => { g.r2.calls++; return g.r2.files.has(key) ? { body: 'x', httpEtag: '"e"', customMetadata: {}, writeHttpMetadata() {} } : null; };
		globalThis.caches ??= { default: { match: async () => null, put: async () => {} } };
		const original = async (key, cookie = '') => {
			const before = g.d1.calls;
			const res = await image({ params: { path: [key, 'o'] }, env: g.env, waitUntil: () => {}, request: new Request(`https://test.local/img/${key}/o`, { headers: { cookie } }) });
			return { status: res.status, calls: g.d1.calls - before };
		};
		const visitor = await original(open);
		check('public original: served, with one database read and no session check', visitor.status === 200 && visitor.calls === 1, JSON.stringify(visitor));
		check('hidden album: no original for a visitor', (await original(hidden)).status === 403);
		check('hidden album: the admin gets the original', (await original(hidden, g.cookie)).status === 200);
		check('folder album: original served while the link is valid', (await original(inFolder)).status === 200);
		await g.req(`admin/folders/${folder.id}`, { method: 'PATCH', body: { expires_at: '2000-01-01' } });
		check('expired folder: no original for a visitor', (await original(inFolder)).status === 403);
		check('expired folder: the admin gets the original', (await original(inFolder, g.cookie)).status === 200);
		check('a photo in no album: no original, not even for the admin', (await original(newKey(), g.cookie)).status === 403);
	}

	console.log('\nBulk actions with 10,000 photos (calls per request, limit 50)');
	{
		const g = await gallery();
		const N = 10000;
		const big = g.album('Big', N);
		const target = g.album('Target', 3);
		const ids = g.ids(big);
		let most = 0;
		const timed = async (path, opts) => {
			const t = Date.now();
			const r = await g.req(path, opts);
			most = Math.max(most, r.calls);
			return { ...r, ms: Date.now() - t };
		};

		const reversed = [...ids].reverse();
		g.d1.log.length = 0;
		const order = await timed(`admin/albums/${big}/order`, { method: 'PUT', body: { ids: reversed } });
		check(`reorder ${N} photos in one request`, order.status === 200 && g.ids(big).join() === reversed.join(), `${order.calls} calls, ${order.ms} ms`);
		g.d1.log.length = 0;
		// Swap two neighbours: only those two rows may be written.
		const swapped = [...reversed];
		[swapped[500], swapped[501]] = [swapped[501], swapped[500]];
		await timed(`admin/albums/${big}/order`, { method: 'PUT', body: { ids: swapped } });
		check('reorder writes only the rows that moved', g.d1.changed(/UPDATE photos SET sort/) === 2, `${g.d1.changed(/UPDATE photos SET sort/)} rows`);
		const foreign = await timed(`admin/albums/${target}/order`, { method: 'PUT', body: { ids: swapped.slice(0, 5) } });
		check('reorder does not touch photos of another album', foreign.status === 200 && g.ids(big).join() === swapped.join());

		// Move 2,000 in two parts, as the admin page sends them.
		const moving = swapped.slice(100, 2100);
		for (let i = 0; i < moving.length; i += 1000) {
			await timed('admin/photos/move', { method: 'POST', body: { ids: moving.slice(i, i + 1000), album_id: target } });
		}
		check('move 2,000 photos keeps their order, after the album\'s own', g.ids(target).slice(3).join() === moving.join()
			&& g.one('SELECT photo_count AS n FROM albums WHERE id = ?', target).n === 2003 && g.one('SELECT photo_count AS n FROM albums WHERE id = ?', big).n === N - 2000);
		check('more than 1,000 in one request is refused', (await g.req('admin/photos/delete', { method: 'POST', body: { ids: ids.slice(0, 1001) } })).status === 400);

		// Delete the 8,000 left, in parts.
		const rest = g.ids(big);
		let slowest = 0;
		for (let i = 0; i < rest.length; i += 1000) {
			const r = await timed('admin/photos/delete', { method: 'POST', body: { ids: rest.slice(i, i + 1000) } });
			slowest = Math.max(slowest, r.ms);
			if (r.data?.deleted !== 1000) check('delete part', false, JSON.stringify(r.data));
		}
		check('delete 8,000 photos in 8 requests', g.one('SELECT photo_count AS n FROM albums WHERE id = ?', big).n === 0
			&& g.one('SELECT COUNT(*) AS n FROM trash').n === 8000, `slowest part ${slowest} ms`);
		const one = JSON.parse(g.one('SELECT data FROM trash LIMIT 1').data);
		check('each trash item can restore its photo', one.photo.key.length === 20 && one.album.id === big && one.album.slug === 'big');

		// Empty the trash as the admin page does: again while something is left.
		const filesBefore = g.r2.files.size;
		let rounds = 0;
		for (let r = { left: 1, removed: 1 }; r.left && r.removed; rounds++) r = (await timed('admin/trash', { method: 'DELETE' })).data;
		check('empty a trash of 8,000 items in a few requests', rounds === 2 && g.one('SELECT COUNT(*) AS n FROM trash').n === 0
			&& g.r2.files.size === filesBefore - 24000, `${rounds} requests`);

		// One album of 5,000 photos: delete, let it expire, and the admin page loading removes it.
		const five = g.album('Five thousand', 5000);
		const del = await timed(`admin/albums/${five}`, { method: 'DELETE' });
		const bytes = g.one('SELECT length(data) AS n FROM trash').n;
		check('delete an album of 5,000 photos', del.status === 200 && g.one('SELECT json_array_length(keys) AS n FROM trash').n === 5000, `${del.ms} ms, ${bytes} bytes in the trash item`);
		const tid = g.one('SELECT id FROM trash').id;
		const rest5 = await timed(`admin/trash/${tid}/restore`, { method: 'POST' });
		check('restore it', rest5.status === 200 && g.one('SELECT photo_count AS n FROM albums WHERE id = ?', five).n === 5000, `${rest5.calls} calls, ${rest5.ms} ms`);
		await timed(`admin/albums/${five}`, { method: 'DELETE' });
		g.db.prepare('UPDATE trash SET deleted_at = ?').run(Date.now() - (TRASH_DAYS + 1) * DAY);
		const files5 = g.r2.files.size;
		const load = await timed('admin/state');
		check('the admin page loading removes expired trash and asks for a recount',
			load.data.trash.length === 0 && load.data.storageStale === true && g.r2.files.size === files5 - 15000, `${load.calls} calls`);

		// A backlog of single photos: 9,000 expired items go in three page loads.
		const many = g.album('Backlog', 9000);
		const mids = g.ids(many);
		for (let i = 0; i < mids.length; i += 1000) await g.req('admin/photos/delete', { method: 'POST', body: { ids: mids.slice(i, i + 1000) } });
		g.db.prepare('UPDATE trash SET deleted_at = ?').run(Date.now() - (TRASH_DAYS + 1) * DAY);
		let loads = 0;
		while (g.one('SELECT COUNT(*) AS n FROM trash').n && loads < 10) { await timed('admin/state'); loads++; }
		check('a backlog of 9,000 expired photos is gone after three page loads', loads === 3, `${loads} loads`);

		const count = await timed('admin/storage', { method: 'POST', body: {} });
		check('recount of what is left', count.status === 200, `${g.r2.files.size} files, ${count.calls} calls`);
		check(`no request made more than ${CALLS} calls`, most <= CALLS, `most: ${most}`);
		// Times are SQLite's on this computer, as a rough guide to how heavy each statement is.
		console.log(`      (most calls in one request: ${most}; reorder ${N}: ${order.ms} ms; slowest delete of 1,000: ${slowest} ms;`
			+ ` delete album of 5,000: ${del.ms} ms, ${bytes} bytes; restore it: ${rest5.ms} ms)`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	let passed = 0;
	const failures = [];
	await runLibChecks((name, ok, detail = '') => {
		if (ok) passed++;
		else failures.push(name);
		console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${!ok && detail ? ` (${detail})` : ''}`);
	});
	console.log(`\n${passed} passed, ${failures.length} failed`);
	if (failures.length) process.exit(1);
}
