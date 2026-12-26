// Checks that need no server: the real API and lib code run here against the real schema in an in-memory
// SQLite database (Node's own, node:sqlite, Node 22.13 or later) and a pretend R2 bucket. This reaches what the
// local server cannot: a database write that fails partway, a save landing in the middle of a recount, files
// that are days old, 10,000 photos, and the number of database and bucket calls each request makes (the free
// plan allows 50; the local server does not enforce it).
// Also here: several clients on one site (lib/clients.js), with two databases and two buckets side by side.
// Run alone with `node scripts/test-lib.mjs`, or as the first part of `npm test`.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { onRequest } from '../functions/api/[[path]].js';
import { onRequestGet as image, onRequestHead as imageHead } from '../functions/img/[[path]].js';
import { onRequestGet as homePage } from '../functions/index.js';
import { onRequestGet as albumPage } from '../functions/a/[[path]].js';
import { onRequestGet as folderPage } from '../functions/f/[[path]].js';
import { withClient, withOwner, wrapKind, readClients } from '../lib/clients.js';
import { onRequest as ownerApi } from '../functions/api/owner/[[path]].js';
import { metaFor } from '../lib/og.js';
import { dayOf } from '../lib/billing.js';
import { publication, yearTotals, MAX_CLIENTS } from '../lib/owner.js';
import { restore, purge, filesOf, TRASH_DAYS } from '../lib/trash.js';
import { billingMonths } from '../lib/billing.js';
import { runNewClientChecks } from './test-new-client.mjs';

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
		if (/\bRETURNING\b/.test(sql)) {
			const results = st.all(...args).map(r => ({ ...r }));
			d1.log.push({ sql, changes: results.length });
			return { results, meta: { changes: results.length } };
		}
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

	console.log('\nUndo: favourites, covers and places come back');
	{
		const g = await gallery();
		const folder = (token, made) => Number(g.db.prepare('INSERT INTO folders (token, title, created_at) VALUES (?, ?, ?)').run(token, token, made).lastInsertRowid);
		const f = folder('client', '2026-01-01 10:00:00');
		const a = g.album('Session', 5, { folder: f });
		const ids = g.ids(a);
		const pick = (photo, client, name) => g.db.prepare("INSERT INTO favorites VALUES (?, ?, ?, ?, '2026-02-03 04:05:06')").run(f, photo, client, name);
		pick(ids[1], 'c1', 'Anna');
		pick(ids[1], 'c2', null);
		pick(ids[3], 'c1', 'Anna');
		const cover = (photo = ids[1]) => {
			g.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(photo, a);
			g.db.prepare('UPDATE folders SET cover_photo_id = ? WHERE id = ?').run(photo, f);
		};
		cover();
		const look = () => JSON.stringify([g.all('SELECT * FROM photos ORDER BY id'), g.all('SELECT * FROM albums ORDER BY id'), g.all('SELECT * FROM folders ORDER BY id'),
			g.all('SELECT * FROM favorites ORDER BY photo_id, client')]);
		const before = look();
		const post = (path, body) => g.req(`admin/${path}`, { method: 'POST', body });

		const del = await post('photos/delete', { ids: [ids[1], ids[3], ids[4]] });
		check('deleting answers the trash items', del.data.deleted === 3 && del.data.trash.length === 3 && g.one('SELECT favorite_count AS n FROM folders').n === 0
			&& g.one('SELECT cover_photo_id AS c FROM albums').c === null, JSON.stringify(del.data));
		const back = await post('trash/restore', { ids: del.data.trash });
		check('undo brings back photos, order, favourites with names, both covers and all counts', back.data?.restored === 3 && look() === before, look());
		check('undo is one batch', back.calls <= 3, `${back.calls} calls`);
		check('a second undo does nothing', (await post('trash/restore', { ids: del.data.trash })).data?.restored === 0 && look() === before);
		check('undo without ids is refused', (await post('trash/restore', { ids: [] })).status === 400);

		const gone = await g.req(`admin/albums/${a}`, { method: 'DELETE' });
		check('deleting an album answers its trash item', gone.data.trash > 0 && g.one('SELECT COUNT(*) AS n FROM favorites').n === 0);
		const again = await g.req(`admin/trash/${gone.data.trash}/restore`, { method: 'POST' });
		check('an album comes back with favourites and covers', again.status === 200 && look() === before, look());
		check('restoring an album stays within the call limit', again.calls <= 6, `${again.calls} calls`);

		// Another cover chosen meanwhile stays.
		const d2 = await post('photos/delete', { ids: [ids[1]] });
		cover(ids[0]);
		await post('trash/restore', { ids: d2.data.trash });
		check('a cover chosen since is kept', g.one('SELECT cover_photo_id AS c FROM albums').c === ids[0] && g.one('SELECT cover_photo_id AS c FROM folders').c === ids[0]
			&& g.one('SELECT favorite_count AS n FROM folders').n === 3);
		cover();

		// Moved to an album outside the folder, and taken back.
		const other = g.album('Elsewhere', 2);
		const start = look();
		const moved = await post('photos/move', { ids: [ids[3], ids[1]], album_id: other });
		check('a move clears favourites and covers', moved.data.moved === 2 && g.one('SELECT favorite_count AS n FROM folders').n === 0 && g.one('SELECT cover_photo_id AS c FROM albums WHERE id = ?', a).c === null);
		check('a move is taken back completely', (await post('photos/unmove', moved.data.undo)).status === 200 && look() === start, look());
		check('a wrong unmove is refused', (await post('photos/unmove', { photos: [1], favorites: [], covers: [] })).status === 400
			&& (await post('photos/unmove', {})).status === 400 && look() === start);
		const m2 = await post('photos/move', { ids: [ids[1]], album_id: other });
		await post('photos/delete', { ids: [ids[1]] });
		check('taking back a move after the photo was deleted adds nothing', (await post('photos/unmove', m2.data.undo)).status === 200
			&& !g.one('SELECT 1 AS x FROM photos WHERE id = ?', ids[1]) && !g.one('SELECT 1 AS x FROM favorites WHERE photo_id = ?', ids[1]));

		// The folder is deleted and a new one gets its id: nothing of the old one may show up there.
		const d3 = await post('photos/delete', { ids: [ids[3]] });
		const whole = await g.req(`admin/albums/${a}`, { method: 'DELETE' });
		await g.req(`admin/folders/${f}`, { method: 'DELETE' });
		const stranger = folder('stranger', '2026-05-05 10:00:00');
		check('(the new folder has the old id)', stranger === f);
		await g.req(`admin/trash/${whole.data.trash}/restore`, { method: 'POST' });
		check('an album is not restored into a new folder with the old id', g.one('SELECT folder_id AS f, hidden AS h FROM albums WHERE id = ?', a).f === null
			&& g.one('SELECT hidden AS h FROM albums WHERE id = ?', a).h === 1);
		g.db.prepare('UPDATE albums SET folder_id = ? WHERE id = ?').run(stranger, a);
		await post('trash/restore', { ids: d3.data.trash });
		check('old favourites do not appear in a new folder', g.one('SELECT COUNT(*) AS n FROM favorites').n === 0
			&& Boolean(g.one('SELECT 1 AS x FROM photos WHERE id = ?', ids[3])));

		// An item from an older version has none of the new fields.
		const d4 = await post('photos/delete', { ids: [ids[0]] });
		g.db.prepare("UPDATE trash SET data = json_remove(data, '$.favorites', '$.album_cover', '$.folder_cover', '$.album.folder_id', '$.album.folder_made') WHERE id = ?").run(d4.data.trash[0]);
		check('a photo deleted by an older version restores', (await post('trash/restore', { ids: d4.data.trash })).data.restored === 1
			&& g.one('SELECT album_id AS a FROM photos WHERE id = ?', ids[0])?.a === a);
		const d5 = await g.req(`admin/albums/${a}`, { method: 'DELETE' });
		g.db.prepare("UPDATE trash SET data = json_remove(data, '$.favorites', '$.folder_cover_key', '$.album.folder_made') WHERE id = ?").run(d5.data.trash);
		check('an album deleted by an older version restores, in its folder', (await g.req(`admin/trash/${d5.data.trash}/restore`, { method: 'POST' })).status === 200
			&& g.one('SELECT folder_id AS f FROM albums WHERE id = ?', a).f === stranger);

		// The same older item, but its folder was deleted and a new one has its id.
		const later = "datetime('now', '+1 hour')";
		const d6 = await g.req(`admin/albums/${a}`, { method: 'DELETE' });
		g.db.prepare("UPDATE trash SET data = json_remove(data, '$.album.folder_made') WHERE id = ?").run(d6.data.trash);
		g.db.prepare(`UPDATE folders SET created_at = ${later} WHERE id = ?`).run(stranger);
		await g.req(`admin/trash/${d6.data.trash}/restore`, { method: 'POST' });
		check('an older item is not restored into a new folder with the old id', g.one('SELECT folder_id AS f FROM albums WHERE id = ?', a).f === null
			&& g.one('SELECT hidden AS h FROM albums WHERE id = ?', a).h === 1);

		// A new album with the id and address of the deleted one is not the photo's album. Also for an older item.
		const d7 = await post('photos/delete', { ids: [ids[0], ids[2]] });
		g.db.prepare("UPDATE trash SET data = json_remove(data, '$.album.made') WHERE id = ?").run(d7.data.trash[1]);
		const { slug } = g.one('SELECT slug FROM albums WHERE id = ?', a);
		const d8 = await g.req(`admin/albums/${a}`, { method: 'DELETE' });
		g.db.prepare(`INSERT INTO albums (id, slug, title, created_at) VALUES (?, ?, 'Another', ${later})`).run(a, slug);
		check('photos do not go into a new album with the old id and address', (await post('trash/restore', { ids: d7.data.trash })).data.restored === 0
			&& g.one('SELECT COUNT(*) AS n FROM photos WHERE album_id = ?', a).n === 0);
		g.db.prepare('DELETE FROM albums WHERE id = ?').run(a);
		await g.req(`admin/trash/${d8.data.trash}/restore`, { method: 'POST' });
		check('they do when the real album is back', (await post('trash/restore', { ids: d7.data.trash })).data.restored === 2);

		// A move between two folders, taken back after things happened in the other one.
		const f1 = folder('one', '2026-06-01 10:00:00');
		const f2 = folder('two', '2026-06-02 10:00:00');
		const from = g.album('From', 2, { folder: f1 });
		const to = g.album('To', 1, { folder: f2 });
		const [m] = g.ids(from);
		const m3 = await post('photos/move', { ids: [m], album_id: to });
		g.db.prepare("INSERT INTO favorites (folder_id, photo_id, client) VALUES (?, ?, 'c9')").run(f2, m);
		g.db.prepare('UPDATE albums SET cover_photo_id = ? WHERE id = ?').run(m, to);
		await post('photos/unmove', m3.data.undo);
		check('a move taken back leaves nothing behind in the other folder', g.one('SELECT album_id AS a FROM photos WHERE id = ?', m).a === from
			&& g.one('SELECT favorite_count AS n FROM folders WHERE id = ?', f2).n === 0 && g.one('SELECT cover_photo_id AS c FROM albums WHERE id = ?', to).c === null
			&& !g.one('SELECT 1 AS x FROM favorites WHERE photo_id = ?', m));
		check('moving photos that are gone answers not found', (await post('photos/move', { ids: [999999], album_id: to })).status === 404);

		// Many favourites in one album: the time must grow with their number, not with its square.
		const busy = g.album('Busy', 1000, { folder: f1 });
		g.db.exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 12)
			INSERT INTO favorites (folder_id, photo_id, client) SELECT ${f1}, p.id, 'visitor-' || c.n FROM photos p, c WHERE p.album_id = ${busy}`);
		const d9 = await g.req(`admin/albums/${busy}`, { method: 'DELETE' });
		const started = Date.now();
		await g.req(`admin/trash/${d9.data.trash}/restore`, { method: 'POST' });
		const ms = Date.now() - started;
		check('an album with 12,000 favourites restores quickly', g.one('SELECT favorite_count AS n FROM folders WHERE id = ?', f1).n === 12000 && ms < 1000, `${ms} ms`);
		console.log(`      (restore with 12,000 favourites: ${ms} ms)`);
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

		// Undo: 1,000 back in one request, and gone again.
		const thousand = g.all('SELECT id FROM trash ORDER BY id LIMIT 1000').map(r => r.id);
		const undo = await timed('admin/trash/restore', { method: 'POST', body: { ids: thousand } });
		check('undo 1,000 deleted photos in one request', undo.data?.restored === 1000 && g.one('SELECT photo_count AS n FROM albums WHERE id = ?', big).n === 1000, `${undo.ms} ms`);
		await timed('admin/photos/delete', { method: 'POST', body: { ids: g.ids(big) } });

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

	await clientChecks(check, sqlite);
	await ownerChecks(check, sqlite);
}

// Several clients on one site: two clients with a database and a bucket each, next to the deployment's own
// (DB, PHOTOS, ADMIN_PASSWORD), which no request may reach while CLIENTS is set. Secrets and passwords are
// random on each run.
async function clientChecks(check, sqlite) {
	const memory = () => { const db = new sqlite.DatabaseSync(':memory:'); db.exec(SCHEMA); return db; };
	const bucket = () => {
		const r2 = fakeR2();
		r2.get = async key => { r2.calls++; return r2.files.has(key) ? { body: 'x', httpEtag: '"e"', customMetadata: {}, writeHttpMetadata() {} } : null; };
		return r2;
	};
	const secret = () => randomBytes(24).toString('hex');
	const newPassword = () => `pw ${randomBytes(12).toString('hex')}`;
	const newToken = () => randomBytes(16).toString('hex'); // 32 characters, as an invite token has
	globalThis.caches ??= { default: { match: async () => null, put: async () => {} } };

	const A = 'anna.example.com';
	const B = 'ben.example.com';
	const list = {
		[A]: { id: 'anna', db: 'DB_A', photos: 'PHOTOS_A', name: 'Anna', img: 'https://img-anna.example.com' },
		[B]: { id: 'ben', db: 'DB_B', photos: 'PHOTOS_B' },
	};
	const dbs = { own: memory(), a: memory(), b: memory() };
	const env = {
		DB: fakeD1(dbs.own), PHOTOS: bucket(), ADMIN_PASSWORD: newPassword(), PHOTOGRAPHER: 'Default name',
		IMG_URL: 'https://img.example.com', BILLING: '{"vat": 0, "rates": [{"from": "2026-01", "per_gb": 1}]}', REPO_URL: 'https://example.com/source',
		// Answers 418, so a page function that got as far as reading the page is told apart from a 404.
		ASSETS: { fetch: async () => new Response('page', { status: 418 }) },
		DB_A: fakeD1(dbs.a), PHOTOS_A: bucket(), DB_B: fakeD1(dbs.b), PHOTOS_B: bucket(),
		SESSION_SECRET: secret(),
		CLIENTS: JSON.stringify(list),
	};
	const context = (request, e, path) => ({
		request, env: e, params: { path }, waitUntil: p => p?.catch?.(() => {}), next: () => { throw new Error('next() called'); },
	});
	// One API request to a host. Answers { status, data, cookie: the cookie it set, calls: database and bucket calls }.
	const api = async (host, path, { method = 'GET', body, cookie = '', xAdmin = '1', env: e = env } = {}) => {
		const stores = Object.values(e).filter(v => typeof v?.calls === 'number');
		const count = () => stores.reduce((n, s) => n + s.calls, 0);
		const before = count();
		const request = new Request(`https://${host}/api/${path}`, {
			method,
			headers: { cookie, 'x-admin': xAdmin, 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const res = await onRequest(context(request, e, path.split('?')[0].split('/')));
		return {
			status: res.status, data: await res.json().catch(() => null),
			cookie: res.headers.get('set-cookie')?.split(';')[0] || '', calls: count() - before,
		};
	};
	const quietly = async fn => {
		const logError = console.error;
		const logged = [];
		console.error = (...a) => logged.push(a.join(' '));
		try { return { ...(await fn()), logged }; } finally { console.error = logError; }
	};
	const one = (db, sql, ...args) => db.prepare(sql).get(...args);
	const setting = (db, key) => one(db, 'SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
	// An invite as scripts/invite.mjs writes it: only the hash of the token and when it stops working.
	const plant = (db, token, expires = Date.now() + 7 * DAY) => db.prepare(
		"INSERT INTO settings (key, value) VALUES ('invite', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
		.run(JSON.stringify({ hash: createHash('sha256').update(token).digest('hex'), expires }));
	const forgetAttempts = () => [dbs.a, dbs.b].forEach(db => db.exec('DELETE FROM login_attempts'));

	console.log('\nSeveral clients: every function goes through the client lookup');
	{
		const folder = fileURLToPath(new URL('../functions/', import.meta.url));
		const files = readdirSync(folder, { recursive: true }).map(String).filter(f => /\.(js|mjs|ts)$/.test(f));
		const bare = [];
		for (const file of files) {
			const exported = await import(pathToFileURL(join(folder, file)).href);
			// The owner panel's API is the one file that goes through withOwner; everything else is a client's.
			const kind = /^api[\\/]owner[\\/]/.test(file) ? 'owner' : 'client';
			for (const [name, value] of Object.entries(exported)) if (wrapKind(value) !== kind) bare.push(`${file}: ${name}`);
		}
		check('every export of every file under functions/ is wrapped, the owner panel\'s API alone by withOwner',
			files.length >= 6 && !bare.length && files.filter(f => /owner/.test(f)).length === 1, bare.join(', ') || `${files.length} files`);
		check('no middleware file under functions/', !files.some(f => /_middleware/.test(f)));
	}

	console.log('\nSeveral clients: lookup');
	{
		const homeA = await api(A, 'home');
		const homeB = await api(B, 'home');
		check('each host answers with its own site name', homeA.status === 200 && homeA.data.photographer === 'Anna'
			&& homeB.status === 200 && homeB.data.photographer === 'Default name', JSON.stringify([homeA.data, homeB.data]));
		check('image domain: the client\'s own, never the deployment\'s', homeA.data.img === 'https://img-anna.example.com' && homeB.data.img === '');
		check('a host in capitals is the same host', (await api('ANNA.Example.COM', 'home')).data?.photographer === 'Anna');

		const unknown = ['other.example.com', 'anna.example.com.', 'example.com', 'tinygallery.pages.dev', 'constructor', '__proto__', 'tostring', 'hasownproperty'];
		const statuses = [];
		for (const host of unknown) {
			statuses.push((await api(host, 'home')).status, (await api(host, 'admin/login', { method: 'POST', body: { password: 'x' } })).status,
				(await api(host, 'admin/invite', { method: 'POST', body: { token: newToken(), password: newPassword() } })).status);
		}
		check('unknown hosts get 404 from the API, with or without a login', statuses.every(s => s === 404), statuses.join());
		const key = newKey();
		env.PHOTOS_A.addPhoto(key);
		env.PHOTOS.addPhoto(key);
		const page = async (handler, host, path, params, method = 'GET') =>
			(await handler(context(new Request(`https://${host}${path}`, { method }), env, params))).status;
		const pages = [
			await page(homePage, 'other.example.com', '/'), await page(albumPage, 'other.example.com', '/a/x', ['x']),
			await page(folderPage, 'other.example.com', '/f/x', ['x']), await page(image, 'other.example.com', `/img/${key}/t`, [key, 't']),
			await page(imageHead, 'other.example.com', `/img/${key}/t`, [key, 't'], 'HEAD'),
		];
		check('unknown hosts get 404 from the pages and /img', pages.every(s => s === 404), pages.join());
		const known = [
			await page(homePage, A, '/'), await page(albumPage, A, '/a/x', ['x']), await page(folderPage, A, '/f/x', ['x']),
			await page(image, A, `/img/${key}/t`, [key, 't']), await page(imageHead, A, `/img/${key}/t`, [key, 't'], 'HEAD'),
		];
		check('a known host gets its pages and files, HEAD too', known.join() === '418,418,418,200,200', known.join());
		check('a file of one client is not at the other', (await page(image, B, `/img/${key}/t`, [key, 't'])) === 404);
		check('{} is a list without clients: every host 404', (await api(A, 'home', { env: { ...env, CLIENTS: '{}' } })).status === 404);
	}

	console.log('\nSeveral clients: what a function is given');
	{
		let given = null;
		const probe = withClient(c => { given = c; return new Response('ok'); });
		await probe(context(new Request(`https://${A}/api/home`), env, ['home']));
		const keys = Object.keys(given.env).sort().join();
		check('the env holds this client\'s database and bucket under the usual names', given.env.DB === env.DB_A && given.env.PHOTOS === env.PHOTOS_A
			&& given.env.CLIENT_ID === 'anna' && given.env.ASSETS === env.ASSETS);
		check('and nothing else of the deployment',
			keys === 'ASSETS,BILLING,CLIENT_ID,DB,ICON,IMG_URL,OWNED,PHOTOGRAPHER,PHOTOS,REPO_URL,SESSION_SECRET' && given.env.BILLING === undefined && given.env.OWNED === false
			&& !Object.values(given.env).some(v => [env.DB, env.PHOTOS, env.DB_B, env.PHOTOS_B, env.ADMIN_PASSWORD, env.CLIENTS, env.IMG_URL, env.BILLING].includes(v)), keys);
		check('the function gets request, params, waitUntil and env only', Object.keys(given).sort().join() === 'env,params,request,waitUntil'
			&& typeof given.waitUntil === 'function');
		const raw = { DB: env.DB, PHOTOS: env.PHOTOS };
		const whole = context(new Request('https://solo.example.com/api/home'), raw, ['home']);
		await probe(whole);
		check('without CLIENTS the function gets everything unchanged', given === whole);
		await probe({ ...whole, env: { ...raw, CLIENTS: '  ' } });
		check('an empty CLIENTS is the same as none', given.env.DB === env.DB && !('CLIENT_ID' in given.env));
	}

	console.log('\nSeveral clients: a wrong setup closes the site, never opens another gallery');
	{
		const own = env.DB.calls + env.PHOTOS.calls;
		const withList = change => { const l = structuredClone(list); change(l); return { ...env, CLIENTS: JSON.stringify(l) }; };
		const broken = {
			'CLIENTS is not JSON': { ...env, CLIENTS: '{"anna.example.com": ' },
			'CLIENTS is a list, not an object': { ...env, CLIENTS: '[]' },
			'a client that is not an object': withList(l => { l[A] = 'DB_A'; }),
			'a host in capitals': withList(l => { l['Carl.example.com'] = { id: 'carl', db: 'DB', photos: 'PHOTOS' }; }),
			'no id': withList(l => { delete l[B].id; }),
			'an id with a slash': withList(l => { l[B].id = 'ben/anna'; }),
			'two hosts with one id': withList(l => { l[B].id = 'anna'; }),
			'two hosts with one database': withList(l => { l[B].db = 'DB_A'; }),
			'two hosts with one bucket': withList(l => { l[B].photos = 'PHOTOS_A'; }),
			'an unknown field': withList(l => { l[B].database = 'DB_B'; }),
			'a source link that is no https address': withList(l => { l[B].repo = 'javascript:alert(1)'; }),
			'an icon outside /icons/': withList(l => { l[B].icon = '//evil.example/x.ico'; }),
			'an image address that is not https': withList(l => { l[B].img = 'http://img.example.com'; }),
			'a database binding that does not exist': withList(l => { l[A].db = 'DB_MISSING'; }),
			'a bucket binding that does not exist': withList(l => { l[A].photos = 'PHOTOS_MISSING'; }),
			'a database name that is a variable': withList(l => { l[A].db = 'SESSION_SECRET'; }),
			'a database name from the prototype': withList(l => { l[A].db = 'constructor'; }),
			'a bucket where the database should be': withList(l => { l[A].db = 'PHOTOS_B'; }),
			'no SESSION_SECRET': { ...env, SESSION_SECRET: undefined },
			'a short SESSION_SECRET': { ...env, SESSION_SECRET: 'x'.repeat(31) },
		};
		for (const [what, e] of Object.entries(broken)) {
			const r = await quietly(() => api(A, 'home', { env: e }));
			check(`${what}: 503, logged`, r.status === 503 && r.logged.length === 1 && r.logged[0].startsWith('CLIENTS: '), `${r.status} ${r.logged.join(' | ')}`);
		}
		const login = await quietly(() => api(A, 'admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD }, env: broken['no SESSION_SECRET'] }));
		check('ADMIN_PASSWORD opens nothing while CLIENTS is set', login.status === 503
			&& (await api(A, 'admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD } })).status === 403);
		check('the deployment\'s own database and bucket were never used', env.DB.calls + env.PHOTOS.calls === own, `${env.DB.calls + env.PHOTOS.calls - own} calls`);
		let thrown = '';
		try { readClients('{"__proto__": {"id": "x", "db": "DB", "photos": "PHOTOS"}}'); } catch (e) { thrown = e.message; }
		check('a host named __proto__ is refused, not read as the list\'s prototype', /hostname/.test(thrown), thrown);
	}

	console.log('\nSeveral clients: invite and login');
	const passwords = { a: newPassword(), b: newPassword() };
	const cookies = {};
	{
		const early = await api(A, 'admin/login', { method: 'POST', body: { password: passwords.a } });
		check('login before a password is chosen points at the invite link', early.status === 403 && /invite link/.test(early.data?.error), JSON.stringify(early.data));
		check('that does not count as a wrong try', one(dbs.a, 'SELECT COUNT(*) AS n FROM login_attempts').n === 0);

		const token = newToken();
		plant(dbs.a, token);
		const use = (host, t, password, opts = {}) => api(host, 'admin/invite', { method: 'POST', body: { token: t, password }, ...opts });
		check('invite needs the x-admin header', (await use(A, token, passwords.a, { xAdmin: '0' })).status === 400);
		const short = await use(A, token, 'x'.repeat(11));
		const long = await use(A, token, 'x'.repeat(201));
		check('password must be 12 to 200 characters', short.status === 400 && long.status === 400 && /12 to 200/.test(short.data?.error));
		const wrong = await use(A, newToken(), passwords.a);
		check('a wrong token is refused', wrong.status === 403 && !wrong.cookie);
		check('an invite of one client is no invite at the other', (await use(B, token, passwords.b)).status === 403 && setting(dbs.b, 'admin_password') === null);
		check('none of that set a password or used up the invite', setting(dbs.a, 'admin_password') === null && setting(dbs.a, 'invite') !== null);

		const spaced = `  ${passwords.a} `;
		const used = await use(A, token, spaced);
		cookies.a = used.cookie;
		check('the invite sets the password and logs in', used.status === 200 && /^session=/.test(used.cookie)
			&& (await api(A, 'admin/state', { cookie: cookies.a })).status === 200, `${used.status}`);
		check('within the call limit', used.calls <= 5, `${used.calls} calls`);
		const stored = setting(dbs.a, 'admin_password');
		check('the database holds a salted hash, not the password', /^pbkdf2\$10000\$[\w-]{22}\$[\w-]{43}$/.test(stored), stored);
		check('the invite is gone', setting(dbs.a, 'invite') === null);
		const again = await use(A, token, newPassword());
		check('a used invite answers like a wrong one', again.status === 403 && again.data?.error === wrong.data?.error && setting(dbs.a, 'admin_password') === stored);
		check('the password is not trimmed', (await api(A, 'admin/login', { method: 'POST', body: { password: passwords.a } })).status === 401
			&& (await api(A, 'admin/login', { method: 'POST', body: { password: spaced } })).status === 200);
		passwords.a = spaced;

		const state = await api(A, 'admin/state', { cookie: cookies.a });
		const text = JSON.stringify(state.data);
		check('state says the password can be changed, and holds neither hash nor invite',
			state.data.ownPassword === true && !text.includes(stored) && !/admin_password|invite|pbkdf2/.test(text));

		// Expired: one second too late.
		const late = newToken();
		plant(dbs.b, late, Date.now() - 1000);
		const expired = await use(B, late, passwords.b);
		check('an expired invite answers like a wrong one', expired.status === 403 && expired.data?.error === wrong.data?.error && setting(dbs.b, 'admin_password') === null);

		// Two requests with the same link at the same moment, each with its own password.
		forgetAttempts();
		const raced = newToken();
		plant(dbs.b, raced);
		const pair = [passwords.b, newPassword()];
		const results = await Promise.all(pair.map(p => use(B, raced, p)));
		const winner = results.findIndex(r => r.status === 200);
		const logins = [];
		for (const p of pair) logins.push((await api(B, 'admin/login', { method: 'POST', body: { password: p } })).status);
		check('two uses of one invite at once: exactly one wins', results.map(r => r.status).sort().join() === '200,403'
			&& logins[winner] === 200 && logins[1 - winner] === 401, `${results.map(r => r.status)} then ${logins}`);
		passwords.b = pair[winner];
		cookies.b = results[winner].cookie;

		// An invite is also the way back in: a new password, and every device logged out.
		forgetAttempts();
		const reset = newToken();
		plant(dbs.b, reset);
		const fresh = newPassword();
		const back = await use(B, reset, fresh);
		check('an invite resets a forgotten password and logs out the old sessions', back.status === 200
			&& (await api(B, 'admin/state', { cookie: cookies.b })).status === 401 && (await api(B, 'admin/state', { cookie: back.cookie })).status === 200
			&& (await api(B, 'admin/login', { method: 'POST', body: { password: passwords.b } })).status === 401);
		passwords.b = fresh;
		cookies.b = back.cookie;

		forgetAttempts();
		const tries = [];
		for (let i = 0; i < 6; i++) tries.push((await use(A, newToken(), newPassword())).status);
		const login = await api(A, 'admin/login', { method: 'POST', body: { password: passwords.a } });
		check('5 wrong invites lock invites out, not the login', tries.join() === '403,403,403,403,403,429' && login.status === 200 && login.calls <= 3, `${tries} ${login.status} ${login.calls}`);
		forgetAttempts();
	}

	console.log('\nSeveral clients: nothing of one client works at the other');
	{
		// The same session epoch on both sides, so only the signing key tells the cookies apart.
		dbs.b.prepare("UPDATE settings SET value = ? WHERE key = 'session_epoch'").run(setting(dbs.a, 'session_epoch'));
		cookies.b = (await api(B, 'admin/login', { method: 'POST', body: { password: passwords.b } })).cookie;
		const cross = [(await api(B, 'admin/state', { cookie: cookies.a })).status, (await api(A, 'admin/state', { cookie: cookies.b })).status,
			(await api(A, 'admin/state', { cookie: cookies.a })).status, (await api(B, 'admin/state', { cookie: cookies.b })).status];
		check('a session of one client is refused by the other', cross.join() === '401,401,200,200', cross.join());

		// The same password hash on both sides: it only fits the client it was made for.
		const hashB = setting(dbs.b, 'admin_password');
		dbs.b.prepare("UPDATE settings SET value = ? WHERE key = 'admin_password'").run(setting(dbs.a, 'admin_password'));
		check('a password hash copied to another client\'s database does not open it',
			(await api(B, 'admin/login', { method: 'POST', body: { password: passwords.a } })).status === 401);
		dbs.b.prepare("UPDATE settings SET value = ? WHERE key = 'admin_password'").run(hashB);
		const other = { ...env, SESSION_SECRET: secret() };
		check('without the right SESSION_SECRET neither the password nor the session works',
			(await api(A, 'admin/login', { method: 'POST', body: { password: passwords.a }, env: other })).status === 401
			&& (await api(A, 'admin/state', { cookie: cookies.a, env: other })).status === 401);
		forgetAttempts();

		// Albums and folders made at A.
		const album = (await api(A, 'admin/albums', { method: 'POST', cookie: cookies.a, body: { title: 'Only at Anna' } })).data;
		const key = newKey();
		env.PHOTOS_A.addPhoto(key);
		const saved = await api(A, `admin/albums/${album.id}/photos`, { method: 'POST', cookie: cookies.a, body: { photos: [{ key, w: 3, h: 2 }] } });
		check('an album and its photo at one client', saved.data?.photos?.[0]?.id > 0 && (await api(A, `album/${album.slug}`)).status === 200);
		check('are not at the other', (await api(B, `album/${album.slug}`)).status === 404 && (await api(B, 'home')).data.albums.length === 0
			&& one(dbs.b, 'SELECT COUNT(*) AS n FROM albums').n === 0 && one(dbs.own, 'SELECT COUNT(*) AS n FROM albums').n === 0);
		const original = async (host, cookie = '') =>
			(await image(context(new Request(`https://${host}/img/${key}/o`, { headers: { cookie } }), env, [key, 'o']))).status;
		check('the original is served at its client only, whatever the session',
			(await original(A)) === 200 && (await original(B)) === 403 && (await original(B, cookies.a)) === 403 && (await original(B, cookies.b)) === 403);

		// The same folder row (id, token, password hash) in both databases: the unlock cookie of one must not
		// open the other, which only the signing key can ensure.
		const folder = (await api(A, 'admin/folders', { method: 'POST', cookie: cookies.a, body: { title: 'Private' } })).data;
		await api(A, `admin/folders/${folder.id}`, { method: 'PATCH', cookie: cookies.a, body: { password: 'folder-password' } });
		const row = one(dbs.a, 'SELECT id, token, title, password_hash FROM folders WHERE id = ?', folder.id);
		dbs.b.prepare('INSERT INTO folders (id, token, title, password_hash) VALUES (?, ?, ?, ?)').run(row.id, row.token, row.title, row.password_hash);
		const unlockA = await api(A, `f/${folder.token}/unlock`, { method: 'POST', body: { password: 'folder-password' } });
		const unlockB = await api(B, `f/${folder.token}/unlock`, { method: 'POST', body: { password: 'folder-password' } });
		const opens = [(await api(A, `f/${folder.token}`, { cookie: unlockA.cookie })).status, (await api(B, `f/${folder.token}`, { cookie: unlockA.cookie })).status,
			(await api(B, `f/${folder.token}`, { cookie: unlockB.cookie })).status, (await api(A, `f/${folder.token}`, { cookie: unlockB.cookie })).status];
		check('a folder unlocked at one client stays locked at the other', unlockA.status === 200 && unlockB.status === 200
			&& unlockA.cookie !== unlockB.cookie && opens.join() === '200,401,200,401', opens.join());

		// A full save at a client: the lookup adds no database or bucket call (the limit is 50, see savePhotos).
		const full = Array.from({ length: 15 }, () => ({ key: newKey(), w: 3, h: 2 }));
		full.forEach(p => env.PHOTOS_A.addPhoto(p.key));
		env.PHOTOS_A.files.delete(`${full[14].key}/o`); // one incomplete photo, so the save also removes files
		const big = await api(A, `admin/albums/${album.id}/photos`, { method: 'POST', cookie: cookies.a, body: { photos: full } });
		check('a save of 15 photos at a client still makes 49 calls', big.calls === 49 && big.data.photos.filter(p => p.id).length === 14, `${big.calls} calls`);
	}

	console.log('\nSeveral clients: change password');
	{
		const change = (current, password, opts = {}) => api(A, 'admin/password', { method: 'PUT', cookie: cookies.a, body: { current, password }, ...opts });
		const next = newPassword();
		check('needs a session', (await change(passwords.a, next, { cookie: '' })).status === 401);
		check('needs the x-admin header', (await change(passwords.a, next, { xAdmin: '0' })).status === 400);
		check('the new password must be 12 to 200 characters', (await change(passwords.a, 'short')).status === 400);
		const wrong = await change(newPassword(), next);
		check('a wrong current password is refused and counted', wrong.status === 403 && one(dbs.a, 'SELECT COUNT(*) AS n FROM login_attempts').n === 1
			&& (await api(A, 'admin/state', { cookie: cookies.a })).status === 200);
		const done = await change(passwords.a, next);
		check('the right one changes it', done.status === 200 && done.calls <= 5, `${done.status}, ${done.calls} calls`);
		const sessions = [(await api(A, 'admin/state', { cookie: cookies.a })).status, (await api(A, 'admin/state', { cookie: done.cookie })).status];
		check('other devices are logged out, this one stays logged in', sessions.join() === '401,200', sessions.join());
		const logins = [(await api(A, 'admin/login', { method: 'POST', body: { password: passwords.a } })).status,
			(await api(A, 'admin/login', { method: 'POST', body: { password: next } })).status];
		check('the old password is out, the new one in', logins.join() === '401,200', logins.join());
		check('the other client is untouched', (await api(B, 'admin/state', { cookie: cookies.b })).status === 200);
		forgetAttempts();
		const tries = [];
		for (let i = 0; i < 6; i++) tries.push((await change(newPassword(), newPassword(), { cookie: done.cookie })).status);
		check('5 wrong current passwords stop further tries', tries.join() === '403,403,403,403,403,429', tries.join());
	}

	console.log('\nOne gallery (no CLIENTS): as before');
	{
		const password = newPassword();
		const soloDb = memory();
		const solo = { DB: fakeD1(soloDb), PHOTOS: bucket(), ADMIN_PASSWORD: password, PHOTOGRAPHER: 'Solo', SESSION_SECRET: secret() };
		const host = 'tinygallery.pages.dev';
		const login = await api(host, 'admin/login', { method: 'POST', body: { password }, env: solo });
		// The cookie as the version before made it: an HMAC keyed with the hash of the password.
		const [, exp, signature] = login.cookie.match(/^session=(\d+)\.(.+)$/) || [];
		const key = createHash('sha256').update(`tinygallery-session:${password}`).digest();
		check('ADMIN_PASSWORD logs in on any host, with the same cookie as before', login.status === 200
			&& signature === createHmac('sha256', key).update(`${exp}:0`).digest('base64url'), login.cookie.slice(0, 20));
		const state = await api(host, 'admin/state', { cookie: login.cookie, env: solo });
		check('state: no password form', state.status === 200 && state.data.ownPassword === false && state.data.photographer === 'Solo');
		const token = newToken();
		plant(soloDb, token);
		check('no invite endpoint', (await api(host, 'admin/invite', { method: 'POST', body: { token, password: newPassword() }, env: solo })).status === 404);
		check('no password endpoint', (await api(host, 'admin/password', { method: 'PUT', cookie: login.cookie, body: { current: password, password: newPassword() }, env: solo })).status === 404
			&& (await api(host, 'admin/login', { method: 'POST', body: { password }, env: solo })).status === 200);
	}
}

// The owner panel: two clients as above, plus the owner's hostname with its own database (owner-schema.sql).
// Requests go to the function Pages would pick: /api/owner/* to the owner panel's, the rest to the gallery's.
async function ownerChecks(check, sqlite) {
	const OWNER_SCHEMA = readFileSync(new URL('../owner-schema.sql', import.meta.url), 'utf8');
	const memory = (schema = SCHEMA) => { const db = new sqlite.DatabaseSync(':memory:'); db.exec(schema); return db; };
	const bucket = () => {
		const r2 = fakeR2();
		r2.get = async key => { r2.calls++; return r2.files.has(key) ? { body: 'x', httpEtag: '"e"', customMetadata: {}, writeHttpMetadata() {} } : null; };
		r2.put = async (key, body, options) => { r2.calls++; r2.files.set(key, { key, size: 100, uploaded: new Date(), customMetadata: options?.customMetadata }); };
		return r2;
	};
	const random = n => randomBytes(n).toString('hex');
	const newPassword = () => `pw ${random(12)}`;
	globalThis.caches ??= { default: { match: async () => null, put: async () => {} } };

	const A = 'anna.example.com';
	const B = 'ben.example.com';
	const P = 'panel.example.com';
	// Months as the clients' time zone has them, so a run around midnight at a month's end stays right.
	const zone = 'Europe/Helsinki';
	const thisMonth = new Date().toLocaleDateString('en-CA', { timeZone: zone }).slice(0, 7);
	const month = n => {
		let [y, m] = thisMonth.split('-').map(Number);
		m += n;
		while (m < 1) { m += 12; y--; }
		while (m > 12) { m -= 12; y++; }
		return `${y}-${String(m).padStart(2, '0')}`;
	};
	const list = {
		[A]: { id: 'anna', db: 'DB_A', photos: 'PHOTOS_A', name: 'Anna' },
		// Ben has a billing setting of his own: another VAT, one price.
		[B]: { id: 'ben', db: 'DB_B', photos: 'PHOTOS_B', name: 'Ben', billing: { vat: 10, timezone: zone, rates: [{ from: month(-6), per_gb: 2 }] } },
	};
	const dbs = { own: memory(), a: memory(), b: memory(), owner: memory(OWNER_SCHEMA) };
	const env = {
		DB: fakeD1(dbs.own), PHOTOS: bucket(), ADMIN_PASSWORD: newPassword(), PHOTOGRAPHER: 'Default name',
		BILLING: JSON.stringify({ vat: 24, timezone: zone, rates: [{ from: month(-6), per_gb: 0.5 }] }),
		ASSETS: { fetch: async () => new Response('page', { status: 418 }) },
		DB_A: fakeD1(dbs.a), PHOTOS_A: bucket(), DB_B: fakeD1(dbs.b), PHOTOS_B: bucket(),
		OWNER_DB: fakeD1(dbs.owner), OWNER_HOST: P, OWNER_PASSWORD: newPassword(),
		SESSION_SECRET: random(24),
		CLIENTS: JSON.stringify(list),
	};
	const context = (request, e, path) => ({
		request, env: e, params: { path }, waitUntil: p => p?.catch?.(() => {}), next: () => { throw new Error('next() called'); },
	});
	// One request. Answers { status, data, text, cookie, setCookie (the whole header), calls }.
	const api = async (host, path, { method = 'GET', body, cookie = '', xAdmin = '1', env: e = env, headers = {} } = {}) => {
		const stores = Object.values(e).filter(v => typeof v?.calls === 'number');
		const count = () => stores.reduce((n, s) => n + s.calls, 0);
		const before = count();
		const request = new Request(`https://${host}/api/${path}`, {
			method,
			headers: { cookie, 'x-admin': xAdmin, 'content-type': 'application/json', ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const parts = path.split('?')[0].split('/');
		const res = parts[0] === 'owner' ? await ownerApi(context(request, e, parts.slice(1))) : await onRequest(context(request, e, parts));
		const text = await res.text();
		let data = null;
		try { data = JSON.parse(text); } catch {}
		const setCookie = res.headers.get('set-cookie') || '';
		return { status: res.status, data, text, cookie: setCookie.split(';')[0], setCookie, location: res.headers.get('location'), calls: count() - before };
	};
	const quietly = async fn => {
		const logError = console.error;
		const logged = [];
		console.error = (...a) => logged.push(a.join(' '));
		try { return { ...(await fn()), logged }; } finally { console.error = logError; }
	};
	const one = (db, sql, ...args) => db.prepare(sql).get(...args);
	const all = (db, sql, ...args) => db.prepare(sql).all(...args);
	const setting = (db, key) => one(db, 'SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
	const publishedAt = db => JSON.parse(setting(db, 'owner') || 'null');
	const forgetAttempts = () => [dbs.a, dbs.b, dbs.owner].forEach(db => db.exec('DELETE FROM login_attempts'));
	const sha = text => createHash('sha256').update(text).digest('hex');
	const plantInvite = (db, token) => db.prepare("INSERT INTO settings (key, value) VALUES ('invite', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
		.run(JSON.stringify({ hash: sha(token), expires: Date.now() + DAY }));
	// A client with a password and a session, set up through an invite.
	const signUp = async (host, db) => {
		const token = random(16);
		const password = newPassword();
		plantInvite(db, token);
		const r = await api(host, 'admin/invite', { method: 'POST', body: { token, password } });
		return { password, cookie: r.cookie };
	};
	const image = async (host, key, size, cookie = '', e = env) => {
		const stores = [e.DB_A, e.DB_B];
		const before = stores.reduce((n, s) => n + s.calls, 0);
		const res = await photoFile(context(new Request(`https://${host}/img/${key}/${size}`, { headers: { cookie } }), e, [key, size.split('?')[0]]));
		return { status: res.status, calls: stores.reduce((n, s) => n + s.calls, 0) - before };
	};
	const photoFile = (await import('../functions/img/[[path]].js')).onRequestGet;

	console.log('\nOwner panel: where it answers');
	{
		const none = { ...env, OWNER_HOST: undefined };
		const off = [];
		for (const host of [P, A, B, 'other.example.com']) off.push((await api(host, 'owner/state', { env: none })).status, (await api(host, 'owner/login', { method: 'POST', body: { password: env.OWNER_PASSWORD }, env: none })).status);
		check('without OWNER_HOST the owner API is 404 on every host', off.every(s => s === 404), off.join());
		const solo = { DB: env.DB, PHOTOS: env.PHOTOS, ADMIN_PASSWORD: env.ADMIN_PASSWORD, OWNER_HOST: P, OWNER_PASSWORD: env.OWNER_PASSWORD, OWNER_DB: env.OWNER_DB, SESSION_SECRET: env.SESSION_SECRET };
		check('and without CLIENTS too, whatever else is set', (await api(P, 'owner/login', { method: 'POST', body: { password: env.OWNER_PASSWORD }, env: solo })).status === 404);

		const elsewhere = [];
		for (const host of [A, B, 'other.example.com', 'constructor']) {
			elsewhere.push((await api(host, 'owner/state')).status, (await api(host, 'owner/login', { method: 'POST', body: { password: env.OWNER_PASSWORD } })).status);
		}
		check('with OWNER_HOST it is 404 on every other host', elsewhere.every(s => s === 404), elsewhere.join());
		check('and asks for a login on its own', (await api(P, 'owner/state')).status === 401);

		const key = newKey();
		env.PHOTOS_A.addPhoto(key);
		const page = async (handler, path, params) => {
			const res = await handler(context(new Request(`https://${P}${path}`), env, params));
			return `${res.status}${res.headers.get('location') || ''}`;
		};
		const gallery = [await page(homePage, '/', []), await page(albumPage, '/a/x', ['x']), await page(folderPage, '/f/x', ['x']),
			await page(photoFile, `/img/${key}/t`, [key, 't']), (await api(P, 'home')).status, (await api(P, 'admin/login', { method: 'POST', body: { password: 'x' } })).status,
			(await api(P, 'admin/owner-entry', { method: 'POST', body: { token: random(16) } })).status];
		check('the owner host has no gallery: / is the panel (418 is the stand-in page), the rest is 404', gallery.join() === '418,404,404,404,404,404,404', gallery.join());

		let given = null;
		const probe = withOwner(c => { given = c; return new Response('ok'); });
		await probe(context(new Request(`https://${P}/api/owner/state`), env, ['state']));
		const values = Object.values(given.env).concat(given.env.CLIENTS.flatMap(c => Object.values(c)));
		check('the owner function gets the databases and no bucket', Object.keys(given.env).sort().join() === 'BILLING,CLIENTS,OWNER_DB,OWNER_PASSWORD,SESSION_SECRET'
			&& given.env.CLIENTS.map(c => Object.keys(c).sort().join()).join('|') === 'DB,billing,host,id,name|DB,billing,host,id,name'
			&& given.env.CLIENTS[0].DB === env.DB_A && given.env.OWNER_DB === env.OWNER_DB
			&& !values.some(v => [env.PHOTOS, env.PHOTOS_A, env.PHOTOS_B, env.DB, env.ADMIN_PASSWORD].includes(v)), Object.keys(given.env).join());
		const client = withClient(c => { given = c; return new Response('ok'); });
		await client(context(new Request(`https://${A}/api/home`), env, ['home']));
		check('a client function gets neither the owner database nor the owner password', given.env.OWNED === true
			&& !Object.values(given.env).some(v => [env.OWNER_DB, env.OWNER_PASSWORD, env.OWNER_HOST].includes(v)), Object.keys(given.env).join());
		check('with an owner panel a client without billing of its own gets the deployment\'s', given.env.BILLING === env.BILLING);
	}

	console.log('\nOwner panel: a wrong setup closes it');
	{
		const withList = change => { const l = structuredClone(list); change(l); return JSON.stringify(l); };
		// [what, env, the owner host's answer, a client's answer]
		const broken = [
			['no OWNER_PASSWORD', { ...env, OWNER_PASSWORD: undefined }, 503, 200],
			['a short OWNER_PASSWORD', { ...env, OWNER_PASSWORD: 'x'.repeat(11) }, 503, 200],
			['no OWNER_DB binding', { ...env, OWNER_DB: undefined }, 503, 200],
			['OWNER_DB that is a variable', { ...env, OWNER_DB: 'a string' }, 503, 200],
			['a short SESSION_SECRET', { ...env, SESSION_SECRET: 'x'.repeat(31) }, 503, 503],
			['CLIENTS that is not JSON', { ...env, CLIENTS: '{' }, 503, 503],
			['OWNER_HOST that is a client\'s host', { ...env, OWNER_HOST: A }, 503, 503],
			['OWNER_HOST in capitals', { ...env, OWNER_HOST: 'Panel.example.com' }, 503, 503],
			['a client given the owner\'s database', { ...env, CLIENTS: withList(l => { l[A].db = 'OWNER_DB'; }) }, 503, 503],
			['a client given the owner\'s database as its bucket', { ...env, CLIENTS: withList(l => { l[A].photos = 'OWNER_DB'; }) }, 503, 503],
		];
		const ownerCalls = env.OWNER_DB.calls;
		for (const [what, e, atOwner, atClient] of broken) {
			const host = e.OWNER_HOST === A ? A : P;
			const r = await quietly(() => api(host, 'owner/login', { method: 'POST', body: { password: env.OWNER_PASSWORD }, env: e }));
			const c = await quietly(() => api(B, 'home', { env: e }));
			check(`${what}: owner ${atOwner}, clients ${atClient}`, r.status === atOwner && c.status === atClient && r.logged.length === 1, `${r.status} ${c.status} ${r.logged.join(' | ')}`);
		}
		check('none of them reached the owner database', env.OWNER_DB.calls === ownerCalls);
	}

	console.log('\nOwner panel: login');
	let owner = '';
	{
		const login = password => api(P, 'owner/login', { method: 'POST', body: { password } });
		check('a wrong password is refused', (await login(newPassword())).status === 401 && (await login(env.ADMIN_PASSWORD)).status === 401);
		const ok = await login(env.OWNER_PASSWORD);
		owner = ok.cookie;
		check('the password logs in, with a cookie for 7 days', ok.status === 200 && /^owner_session=\d+\.[\w-]{43}$/.test(owner)
			&& /HttpOnly; Secure; SameSite=Strict; Max-Age=604800/.test(ok.setCookie), ok.setCookie.replace(/=[^;]+/, '=…'));
		check('writes need the x-admin header', (await api(P, 'owner/clients/anna', { method: 'PATCH', cookie: owner, xAdmin: '0', body: { note: 'x' } })).status === 400);

		forgetAttempts();
		const tries = [];
		for (let i = 0; i < 6; i++) tries.push((await login(newPassword())).status);
		check('5 wrong tries lock the owner login, counted in the owner database only', tries.join() === '401,401,401,401,401,429'
			&& one(dbs.owner, 'SELECT COUNT(*) AS n FROM login_attempts').n === 5 && one(dbs.a, 'SELECT COUNT(*) AS n FROM login_attempts').n === 0, tries.join());
		forgetAttempts();
	}

	console.log('\nOwner panel: first load');
	const clients = {};
	let state;
	const load = async (e = env) => {
		const r = await api(P, 'owner/state', { cookie: owner, env: e });
		state = r.data;
		return r;
	};
	const client = id => state.clients.find(c => c.id === id);
	const patch = (id, body, opts = {}) => api(P, `owner/clients/${id}`, { method: 'PATCH', cookie: owner, body, ...opts });
	{
		clients.a = await signUp(A, dbs.a);
		const first = await load();
		check('each client of CLIENTS gets a row: active, no limit, the prices of its billing setting', first.status === 200 && state.clients.length === 2
			&& client('anna').status === 'active' && client('anna').limit_bytes === null && client('anna').rates[0].per_gb === 0.5
			&& client('ben').rates[0].per_gb === 2 && client('ben').default_vat === 10 && client('anna').default_vat === 24, JSON.stringify(state.clients).slice(0, 300));
		check('and is published to its own database at once', publishedAt(dbs.a)?.version === client('anna').version && publishedAt(dbs.b)?.status === 'active'
			&& publishedAt(dbs.b).billing.rates[0].per_gb === 2 && !client('anna').unpublished);
		check('the list shows name, host, password, last login and photos', client('anna').host === A && client('anna').name === 'Anna'
			&& client('anna').has_password === true && client('ben').has_password === false && client('anna').last_login > Date.now() - 60000
			&& client('ben').last_login === null && client('anna').photos === 0 && client('anna').connected === true);
		const again = await load();
		check('a second load makes one batch per client and writes nothing', again.calls === 4 && publishedAt(dbs.a).version === client('anna').version, `${again.calls} calls`);
		check('the first load is in the log', state.log.filter(l => l.action === 'new client').length === 2 && state.log.some(l => l.action === 'login'));
		const hash = setting(dbs.a, 'admin_password');
		check('no secret is in the answer', ![env.OWNER_PASSWORD, env.SESSION_SECRET, env.ADMIN_PASSWORD, hash, clients.a.password].some(v => again.text.includes(v))
			&& !/pbkdf2|session_epoch|"hash"/.test(again.text));
	}

	console.log('\nOwner panel: sessions are apart');
	{
		const asClient = owner.replace('owner_session=', 'session=');
		const asOwner = clients.a.cookie.replace('session=', 'owner_session=');
		const got = [(await api(A, 'admin/state', { cookie: owner })).status, (await api(A, 'admin/state', { cookie: asClient })).status,
			(await api(P, 'owner/state', { cookie: clients.a.cookie })).status, (await api(P, 'owner/state', { cookie: asOwner })).status,
			(await api(A, 'admin/state', { cookie: clients.a.cookie })).status, (await api(P, 'owner/state', { cookie: owner })).status];
		check('the owner cookie is nothing at a client, a client cookie nothing at the panel', got.join() === '401,401,401,401,200,200', got.join());
		const other = { ...env, OWNER_PASSWORD: newPassword() };
		check('a new OWNER_PASSWORD ends the owner\'s sessions', (await api(P, 'owner/state', { cookie: owner, env: other })).status === 401);
		const out = await api(P, 'owner/logout-all', { method: 'POST', cookie: owner });
		const old = owner;
		owner = (await api(P, 'owner/login', { method: 'POST', body: { password: env.OWNER_PASSWORD } })).cookie;
		check('log out on all devices ends them too', out.status === 200 && (await api(P, 'owner/state', { cookie: old })).status === 401
			&& (await api(P, 'owner/state', { cookie: owner })).status === 200);
	}

	console.log('\nOwner panel: publishing');
	{
		// The client's database refuses the write: the change is kept in the owner database and reported.
		env.DB_A.failOn = sql => /VALUES \('owner'/.test(sql);
		const failed = await quietly(() => patch('anna', { note: 'Pays by invoice' }));
		const before = publishedAt(dbs.a).version;
		check('a change that cannot be published is saved and says so', failed.status === 200 && failed.data.ok === true && failed.data.published === false
			&& /could not be reached/.test(failed.data.error) && one(dbs.owner, "SELECT note, version FROM clients WHERE id = 'anna'").version === before + 1, failed.text);
		const during = await quietly(() => load());
		check('a client whose database cannot be read is an error in the list, the others are fine', during.status === 200 && Boolean(client('anna').error)
			&& client('anna').note === 'Pays by invoice' && !client('ben').error && client('ben').photos === 0, JSON.stringify(client('anna')));
		env.DB_A.failOn = null;
		const after = await load();
		check('loading the panel publishes it again', publishedAt(dbs.a).version === before + 1 && !client('anna').error && !client('anna').unpublished && after.calls === 4, `${after.calls} calls`);

		// An older version must not replace a newer one.
		const row = one(dbs.owner, "SELECT * FROM clients WHERE id = 'anna'");
		dbs.a.prepare("UPDATE settings SET value = ? WHERE key = 'owner'").run(publication({ ...row, version: 99, status: 'paused' }, []));
		const older = await patch('anna', { note: 'Another note' });
		check('an older version does not overwrite a newer one', older.data.published === false && /newer version/.test(older.data.error)
			&& publishedAt(dbs.a).version === 99 && publishedAt(dbs.a).status === 'paused', older.text);
		await load();
		check('and the list says so', /newer version/.test(client('anna').unpublished || ''));
		dbs.a.prepare("DELETE FROM settings WHERE key = 'owner'").run();
		await load();
		check('a client that lost its copy gets it back on the next load', publishedAt(dbs.a)?.version === client('anna').version && publishedAt(dbs.a).status === 'active');

		check('changes are refused when they are not valid', (await patch('anna', { status: 'gone' })).status === 400 && (await patch('anna', { limit_gb: -1 })).status === 400
			&& (await patch('anna', { limit_gb: 'much' })).status === 400 && (await patch('anna', {})).status === 400 && (await patch('nobody', { note: 'x' })).status === 404
			&& (await patch('anna', { note: 'x'.repeat(501) })).status === 400);
		const site = await api(A, 'admin/site-name', { method: 'PUT', cookie: clients.a.cookie, body: { name: 'owner' } });
		check('no client API writes the published row', site.status === 200 && publishedAt(dbs.a).version === client('anna').version
			&& !readFileSync(new URL('../functions/api/[[path]].js', import.meta.url), 'utf8').match(/setSetting\(env, '(owner|owner_entry)'|VALUES \('owner/));
		await api(A, 'admin/site-name', { method: 'PUT', cookie: clients.a.cookie, body: { name: 'Anna' } });
	}

	console.log('\nOwner panel: prices');
	{
		const put = (id, body) => api(P, `owner/clients/${id}/rates`, { method: 'PUT', cookie: owner, body });
		const remove = (id, from) => api(P, `owner/clients/${id}/rates/${from}`, { method: 'DELETE', cookie: owner });
		const now = await put('anna', { from: thisMonth, per_gb: 0.25 });
		const next = await put('anna', { from: month(2), per_gb: 0.3, vat: 0 });
		await load();
		check('a price for this month or a later one is taken', now.status === 200 && next.status === 200 && now.data.published === true
			&& client('anna').rates.map(r => `${r.from}:${r.per_gb}:${r.vat ?? '-'}`).join() === `${month(-6)}:0.5:-,${thisMonth}:0.25:-,${month(2)}:0.3:0`, JSON.stringify(client('anna').rates));
		check('the current price is shown with its VAT', client('anna').price.per_gb === 0.25 && client('anna').price.vat === 24);
		check('and published to the client', publishedAt(dbs.a).billing.rates.length === 3 && publishedAt(dbs.a).version === client('anna').version);
		const past = await put('anna', { from: month(-1), per_gb: 9 });
		const replacePast = await put('anna', { from: month(-6), per_gb: 9 });
		check('a price for a month that is over is refused', past.status === 400 && replacePast.status === 400 && client('anna').rates[0].per_gb === 0.5);
		const bad = [await put('anna', { from: thisMonth, per_gb: -0.01 }), await put('anna', { from: thisMonth, per_gb: 100.01 }), await put('anna', { from: thisMonth, per_gb: 'x' }),
			await put('anna', { from: thisMonth, per_gb: 1, vat: 101 }), await put('anna', { from: thisMonth, per_gb: 1, vat: -1 }),
			await put('anna', { from: `${thisMonth.slice(0, 4)}-13`, per_gb: 1 }), await put('anna', { from: 'soon', per_gb: 1 }), await put('anna', { from: thisMonth })];
		check('prices and VAT must be between 0 and 100, the month a month', bad.every(r => r.status === 400), bad.map(r => r.status).join());
		const fine = [await put('anna', { from: thisMonth, per_gb: 0.12345 }), await put('anna', { from: thisMonth, per_gb: 1, vat: 13.55 })];
		check('more decimals than a bill works with are refused', fine.every(r => r.status === 400 && /decimal/.test(r.data.error)), fine.map(r => r.status).join());
		check('0 and 100 are in range',(await put('anna', { from: month(3), per_gb: 0, vat: 100 })).status === 200 && (await put('anna', { from: month(4), per_gb: 100, vat: 0 })).status === 200);
		const gone = [(await remove('anna', month(3))).status, (await remove('anna', month(4))).status, (await remove('anna', thisMonth)).status,
			(await remove('anna', month(-6))).status, (await remove('anna', month(5))).status];
		check('only a price that has not started can be removed', gone.join() === '200,200,400,400,404', gone.join());
		const replaced = await put('anna', { from: thisMonth, per_gb: 0.2 });
		await load();
		check('this month\'s price can be replaced', replaced.status === 200 && client('anna').rates.length === 3 && client('anna').price.per_gb === 0.2);

		const billing = await api(A, 'admin/billing', { cookie: clients.a.cookie });
		const rows = Object.fromEntries(billing.data.months.map(m => [m.month, m]));
		check('the client\'s Billing page uses the published prices and the deployment\'s time zone', billing.status === 200 && billing.data.timezone === zone
			&& rows[thisMonth].per_gb === 0.2 && rows[month(-1)].per_gb === 0.5 && rows[thisMonth].vat === 24, JSON.stringify(billing.data).slice(0, 200));
		const noRates = { CLIENT_ID: 'x', BILLING: '{"timezone": "Pacific/Kiritimati"}' };
		const noon = Date.UTC(2027, 0, 31, 12);
		check('days are the time zone\'s days also before any price is set', dayOf(noRates, noon) === '2027-02-01' && dayOf({ BILLING: noRates.BILLING }, noon) === '2027-01-31');
	}

	console.log('\nOwner panel: bills');
	{
		// Anna stored 3.2 GB in the month before last, 4.5 GB last month (5.1 at its highest), and has 4.5 GB now.
		const day = dbs.a.prepare('INSERT INTO storage_days (day, bytes, closing) VALUES (?, ?, ?)');
		day.run(`${month(-2)}-10`, 3.2e9, 3.2e9);
		day.run(`${month(-1)}-05`, 5.1e9, 4.5e9);
		day.run(`${thisMonth}-01`, 4.5e9, 4.5e9);
		const made = await load();
		const bills = Object.fromEntries(client('anna').bills.map(b => [b.month, b]));
		// 4 GB at 0.50 = 2.00 + 24% 0.48; 6 GB at 0.50 = 3.00 + 0.72.
		check('finished months with a known size get a bill', client('anna').bills.length === 2 && bills[month(-2)].gb === 4 && bills[month(-2)].total === 248
			&& bills[month(-1)].gb === 6 && bills[month(-1)].net === 300 && bills[month(-1)].tax === 72 && bills[month(-1)].peak_bytes === 5.1e9, JSON.stringify(client('anna').bills));
		check('months without a size and the current month get none', !bills[month(-3)] && !bills[thisMonth] && client('ben').bills.length === 0);
		check('the bills are published in the same load', publishedAt(dbs.a).bills.length === 2 && publishedAt(dbs.a).version === client('anna').version && !client('anna').unpublished, `${made.calls} calls`);
		check('unpaid and the year\'s totals are sums of the stored cents', client('anna').unpaid === 620
			&& client('anna').years.reduce((n, y) => n + y.total, 0) === 620 && state.years.reduce((n, y) => n + y.unpaid, 0) === 620);

		// Afterwards the recorded sizes change, and someone edits a past price in the owner database by hand.
		dbs.a.prepare('UPDATE storage_days SET bytes = 9.9e9, closing = 9.9e9 WHERE day = ?').run(`${month(-1)}-05`);
		const rates = JSON.parse(one(dbs.owner, "SELECT rates FROM clients WHERE id = 'anna'").rates);
		rates[0].per_gb = 7;
		dbs.owner.prepare("UPDATE clients SET rates = ? WHERE id = 'anna'").run(JSON.stringify(rates));
		const version = client('anna').version;
		await load();
		const still = Object.fromEntries(client('anna').bills.map(b => [b.month, b]));
		check('a bill never changes afterwards', still[month(-1)].total === 372 && still[month(-1)].per_gb === 0.5 && still[month(-2)].total === 248
			&& client('anna').bills.length === 2 && client('anna').version === version);
		rates[0].per_gb = 0.5;
		dbs.owner.prepare("UPDATE clients SET rates = ? WHERE id = 'anna'").run(JSON.stringify(rates));

		const page = async () => Object.fromEntries((await api(A, 'admin/billing', { cookie: clients.a.cookie })).data.months.map(m => [m.month, m]));
		let shown = await page();
		check('the client sees the bill\'s figures, not new ones, and that it is unpaid', shown[month(-1)].total === 372 && shown[month(-1)].gb === 6
			&& shown[month(-1)].peak.bytes === 5.1e9 && shown[month(-1)].paid === false && shown[thisMonth].paid === undefined && shown[thisMonth].gb === 10, JSON.stringify(shown[month(-1)]));

		const mark = (m, paid) => api(P, `owner/clients/anna/bills/${m}`, { method: 'PUT', cookie: owner, body: { paid } });
		const paid = await mark(month(-1), true);
		await load();
		shown = await page();
		check('a bill marked paid is paid in the panel and on the client\'s page', paid.status === 200 && paid.data.published === true
			&& client('anna').bills.find(b => b.month === month(-1)).paid === true && client('anna').unpaid === 248 && shown[month(-1)].paid === true && shown[month(-2)].paid === false);
		const year = yearTotals(all(dbs.owner, 'SELECT * FROM bills'));
		check('totals: paid and unpaid add up', year.reduce((n, y) => n + y.paid, 0) === 372 && year.reduce((n, y) => n + y.unpaid, 0) === 248
			&& state.years.reduce((n, y) => n + y.total, 0) === 620);
		await mark(month(-1), false);
		await load();
		check('and can be marked unpaid again', client('anna').unpaid === 620 && (await page())[month(-1)].paid === false && (await mark('1999-01', true)).status === 404);
		check('the client\'s page is read-only', (await api(A, `admin/billing/${month(-1)}`, { method: 'PUT', cookie: clients.a.cookie, body: { paid: true } })).status === 404);
		check('paid marks are in the log', state.log.some(l => l.action === 'paid' && l.detail === month(-1)) && state.log.some(l => l.action === 'unpaid'));
	}

	console.log('\nOwner panel: storage limit');
	{
		const album = (await api(A, 'admin/albums', { method: 'POST', cookie: clients.a.cookie, body: { title: 'Limited' } })).data;
		const photos = n => Array.from({ length: n }, () => { const key = newKey(); env.PHOTOS_A.addPhoto(key); return { key, w: 3, h: 2 }; });
		const save = list => api(A, `admin/albums/${album.id}/photos`, { method: 'POST', cookie: clients.a.cookie, body: { photos: list } });
		const put = (key, size = 't') => api(A, `admin/upload/${key}/${size}`, { method: 'PUT', cookie: clients.a.cookie, body: 'x', headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
		const stored = () => JSON.parse(setting(dbs.a, 'storage'));
		// 3,000 bytes: ten photos of three 100-byte files.
		const set = await patch('anna', { limit_gb: 0.000003 });
		check('the limit is published in bytes', set.data.published === true && publishedAt(dbs.a).limit === 3000 && (await patch('anna', { limit_gb: 0 })).status === 400);
		const uncounted = await save(photos(2));
		check('a size that was never counted limits nothing', uncounted.data.photos.every(p => p.id) && (await put(newKey())).status === 200);
		const counted = (await api(A, 'admin/storage', { method: 'POST', cookie: clients.a.cookie, body: {} })).data;
		const list = photos(15);
		const part = await save(list);
		const added = part.data.photos.filter(p => p.id).length;
		const refused = part.data.photos.filter(p => p.limit);
		check('a save takes the photos that fit, in order, and refuses the rest', counted.bytes === 600 && added === 8 && refused.length === 7
			&& part.data.photos.slice(0, 8).every(p => p.id) && /storage limit is reached/.test(refused[0].error) && /trash/.test(refused[0].error), JSON.stringify(part.data.photos.map(p => Boolean(p.id))));
		check('it still makes 49 calls at most', part.calls === 49, `${part.calls} calls`);
		check('the refused photos\' files are removed, the others kept', list.slice(8).every(p => !env.PHOTOS_A.files.has(`${p.key}/o`)) && list.slice(0, 8).every(p => env.PHOTOS_A.has(p.key)));
		check('the gallery is exactly full', stored().bytes === 3000 && (await api(A, 'admin/state', { cookie: clients.a.cookie })).data.limit === 3000);
		const full = await put(newKey());
		check('uploading a file is refused at the limit, in one database call more than the session', full.status === 507 && full.data.limit === true && full.calls === 2, `${full.status} ${full.calls}`);
		check('and a save too', (await save(photos(1))).data.photos[0].limit === true);
		check('the gallery stays online', (await api(A, 'home')).status === 200 && (await api(A, `album/${album.slug}`)).data.photos.length === 10);

		const [gone] = all(dbs.a, 'SELECT id FROM photos ORDER BY id');
		await api(A, 'admin/photos/delete', { method: 'POST', cookie: clients.a.cookie, body: { ids: [gone.id] } });
		check('deleting frees nothing while the photo is in the trash', (await put(newKey())).status === 507);
		const back = await api(A, `admin/trash/${one(dbs.a, 'SELECT id FROM trash').id}/restore`, { method: 'POST', cookie: clients.a.cookie });
		check('restoring from the trash is always allowed', back.status === 200 && one(dbs.a, 'SELECT COUNT(*) AS n FROM photos').n === 10);

		await patch('anna', { limit_gb: 0.0000033 });
		const one300 = await save(photos(2));
		check('a higher limit lets one more photo in, not two', one300.data.photos.map(p => Boolean(p.id)).join() === 'true,false' && stored().bytes === 3300);
		await patch('anna', { limit_gb: '' });
		check('no limit: uploads go on', publishedAt(dbs.a).limit === null && (await put(newKey())).status === 200 && (await save(photos(1))).data.photos[0].id > 0);
		await load();
		check('the list shows the storage', client('anna').storage.bytes === 3600 && client('anna').limit_bytes === null && client('anna').photos === 12);
	}

	console.log('\nOwner panel: paused and closed');
	{
		const keyOf = slug => one(dbs.a, 'SELECT p.key FROM photos p JOIN albums a ON a.id = p.album_id WHERE a.slug = ? LIMIT 1', slug).key;
		const folder = (await api(A, 'admin/folders', { method: 'POST', cookie: clients.a.cookie, body: { title: 'Private' } })).data;
		const inside = (await api(A, 'admin/albums', { method: 'POST', cookie: clients.a.cookie, body: { title: 'Inside', folder_id: folder.id } })).data;
		const k = newKey();
		env.PHOTOS_A.addPhoto(k);
		await api(A, `admin/albums/${inside.id}/photos`, { method: 'POST', cookie: clients.a.cookie, body: { photos: [{ key: k, w: 3, h: 2 }] } });
		const key = keyOf('limited');
		const fav = { client: 'c'.repeat(16), key: k, on: true };
		// Every address a visitor can reach, with the answer while the gallery is open.
		const PUBLIC = [
			['GET', 'home', 200],
			['GET', `album/limited`, 200],
			['GET', `album/inside?f=${folder.token}`, 200],
			['GET', 'album/no-such-album', 404],
			['GET', `f/${folder.token}`, 200],
			['GET', 'f/NoSuchFolder', 404],
			['POST', `f/${folder.token}/unlock`, 401, { password: 'x' }],
			['GET', `f/${folder.token}/favorites?client=${fav.client}`, 200],
			['POST', `f/${folder.token}/favorites`, 200, fav],
		];
		const visit = async e => {
			const got = [];
			for (const [method, path, , body] of PUBLIC) got.push(await api(A, path, { method, body, env: e }));
			return got;
		};
		const files = async (cookie = '') => [(await image(A, key, 'o', cookie)).status, (await image(A, key, 'o?dl', cookie)).status, (await image(A, key, 't', cookie)).status, (await image(A, key, 'd', cookie)).status].join();
		const previews = async () => {
			const out = [];
			for (const path of ['/', '/a/limited', `/f/${folder.token}`, `/f/${folder.token}/inside`]) out.push(await metaFor(given(), new Request(`https://${A}${path}`), path));
			return out;
		};
		// The env a client function gets, for the code that is called without the wrapper here.
		let scoped = null;
		const given = () => scoped;
		await withClient(c => { scoped = c.env; return new Response('ok'); })(context(new Request(`https://${A}/`), env, []));

		forgetAttempts();
		const open = await visit(env);
		check('open: every public address answers as usual', open.map(r => r.status).join() === PUBLIC.map(p => p[2]).join(), open.map(r => r.status).join());
		// The same visits on a site without an owner panel: the status must cost no database call.
		const plain = { ...env, OWNER_HOST: undefined };
		forgetAttempts();
		dbs.a.prepare('DELETE FROM favorites').run();
		const unowned = await visit(plain);
		const originalCalls = [(await image(A, key, 'o')).calls, (await image(A, key, 'o', '', plain)).calls];
		check('reading the status makes no extra database call on any of them', open.map(r => r.calls).join() === unowned.map(r => r.calls).join()
			&& originalCalls.join() === '1,1', `${open.map(r => r.calls)} / ${unowned.map(r => r.calls)} / ${originalCalls}`);
		check('open: files and link previews as usual', (await files()) === '200,200,200,200' && (await previews())[1].title === 'Limited');

		const paused = await patch('anna', { status: 'paused' });
		forgetAttempts();
		dbs.a.prepare('DELETE FROM favorites').run();
		const shut = await visit(env);
		check('paused: every public address answers 503 { paused } with the site name at most', paused.data.published === true
			&& shut.every(r => r.status === 503 && r.data.paused === true && Object.keys(r.data).every(f => ['paused', 'photographer'].includes(f))), shut.map(r => r.status).join());
		check('paused: no originals and no downloads; thumbnails and display copies still load for who has the address', (await files()) === '403,403,200,200');
		const closedPreviews = await previews();
		check('paused: link previews show the site name only', closedPreviews.every(m => m.title === 'Anna' && m.cover === null && m.description === ''), JSON.stringify(closedPreviews));
		check('paused: nothing was counted or saved for the visitor', one(dbs.a, 'SELECT COUNT(*) AS n FROM favorites').n === 0 && one(dbs.a, 'SELECT COUNT(*) AS n FROM login_attempts').n === 0);
		check('an owner row is ignored on a site without an owner panel', (await api(A, 'home', { env: plain })).status === 200);

		const login = await api(A, 'admin/login', { method: 'POST', body: { password: clients.a.password } });
		const st = await api(A, 'admin/state', { cookie: login.cookie });
		check('paused: the client still logs in and is told', login.status === 200 && st.data.status === 'paused' && (await api(A, 'admin/state', { cookie: clients.a.cookie })).status === 200);
		const k2 = newKey();
		env.PHOTOS_A.addPhoto(k2);
		const up = [(await api(A, `admin/upload/${newKey()}/t`, { method: 'PUT', cookie: login.cookie, body: 'x', headers: { 'content-type': 'image/jpeg', 'content-length': '3' } })).status,
			(await api(A, `admin/albums/${inside.id}/photos`, { method: 'POST', cookie: login.cookie, body: { photos: [{ key: k2, w: 3, h: 2 }] } })).status];
		check('paused: uploads are refused', up.join() === '403,403' && env.PHOTOS_A.has(k2), up.join());
		const [last] = all(dbs.a, 'SELECT id FROM photos WHERE key NOT IN (?, ?) ORDER BY id DESC', key, k);
		check('paused: the client can look and delete', (await api(A, `admin/albums/${inside.id}`, { cookie: login.cookie })).status === 200
			&& (await image(A, key, 'o', login.cookie)).status === 200
			&& (await api(A, 'admin/photos/delete', { method: 'POST', cookie: login.cookie, body: { ids: [last.id] } })).data?.deleted === 1);

		const closed = await patch('anna', { status: 'closed' });
		forgetAttempts();
		const shut2 = await visit(env);
		const again = await api(A, 'admin/login', { method: 'POST', body: { password: clients.a.password } });
		const token = random(16);
		plantInvite(dbs.a, token);
		const invited = await api(A, 'admin/invite', { method: 'POST', body: { token, password: newPassword() } });
		check('closed: as paused for visitors', closed.data.published === true && shut2.every(r => r.status === 503 && r.data.paused === true) && (await files()) === '403,403,200,200');
		check('closed: the client cannot log in, not with an invite either, and open sessions stop at once', again.status === 403 && /closed/.test(again.data.error) && !again.cookie
			&& invited.status === 403 && !invited.cookie && setting(dbs.a, 'invite') !== null
			&& (await api(A, 'admin/state', { cookie: login.cookie })).status === 401 && (await api(A, 'admin/state', { cookie: clients.a.cookie })).status === 401
			&& (await image(A, key, 'o', login.cookie)).status === 403, `${again.status} ${invited.status}`);
		const entry = await api(P, 'owner/clients/anna/entry', { method: 'POST', cookie: owner });
		const inAsOwner = await api(A, 'admin/owner-entry', { method: 'POST', body: { token: entry.data.url.split('#owner=')[1] } });
		check('closed: the owner still gets in', inAsOwner.status === 200 && (await api(A, 'admin/state', { cookie: inAsOwner.cookie })).data?.status === 'closed');
		await load();
		check('neither changes the bills or the prices', client('anna').status === 'closed' && client('anna').bills.length === 2 && client('anna').rates.length === 3);

		await patch('anna', { status: 'active' });
		forgetAttempts();
		const reopened = await visit(env);
		check('active again: everything is back, the old sessions too', reopened.map(r => r.status).join() === PUBLIC.map(p => p[2]).join()
			&& (await api(A, 'admin/state', { cookie: clients.a.cookie })).status === 200 && (await files()) === '200,200,200,200', reopened.map(r => r.status).join());
		check('status changes are in the log', state.log.some(l => l.action === 'settings' && /paused to closed/.test(l.detail)));
		forgetAttempts();
	}

	console.log('\nOwner panel: open as client');
	{
		const enter = (host, token, opts = {}) => api(host, 'admin/owner-entry', { method: 'POST', body: { token }, ...opts });
		const make = async id => (await api(P, `owner/clients/${id}/entry`, { method: 'POST', cookie: owner })).data.url;
		const loginBefore = setting(dbs.a, 'last_login');
		const url = await make('anna');
		const token = url.split('#owner=')[1];
		const kept = JSON.parse(setting(dbs.a, 'owner_entry'));
		check('the address has a one-time token; the database only its hash, for a minute', url.startsWith(`https://${A}/admin#owner=`) && /^[A-Za-z0-9]{32}$/.test(token)
			&& kept.hash === sha(token) && !setting(dbs.a, 'owner_entry').includes(token) && kept.expires > Date.now() + 50000 && kept.expires <= Date.now() + 60000);
		const wrong = [(await enter(A, token, { xAdmin: '0' })).status, (await enter(A, random(16))).status, (await enter(B, token)).status, (await enter(A, 'short')).status];
		check('it needs the x-admin header, the right token and the right client', wrong.join() === '400,403,403,403', wrong.join());
		const inside = await enter(A, token);
		const st = await api(A, 'admin/state', { cookie: inside.cookie });
		check('it gives a session marked as the owner\'s, for 2 hours', inside.status === 200 && /^session=\d+\.o\.[\w-]{43}$/.test(inside.cookie)
			&& /Max-Age=7200/.test(inside.setCookie) && st.status === 200 && st.data.asOwner === true, inside.setCookie.replace(/=[^;]+/, '=…'));
		check('the client\'s own session is not marked', (await api(A, 'admin/state', { cookie: clients.a.cookie })).data.asOwner === false);
		check('once', (await enter(A, token)).status === 403 && setting(dbs.a, 'owner_entry') === null);
		check('it is not a login of the client', setting(dbs.a, 'last_login') === loginBefore);

		forgetAttempts();
		const late = random(16);
		dbs.a.prepare("INSERT INTO settings (key, value) VALUES ('owner_entry', ?)").run(JSON.stringify({ hash: sha(late), expires: Date.now() - 1 }));
		check('an expired token is refused', (await enter(A, late)).status === 403);
		const raced = (await make('anna')).split('#owner=')[1];
		const pair = await Promise.all([enter(A, raced), enter(A, raced)]);
		check('two uses at once: exactly one gets in', pair.map(r => r.status).sort().join() === '200,403', pair.map(r => r.status).join());

		// The mark cannot be added to a client's session or taken off the owner's.
		const [, exp, sig] = inside.cookie.match(/^session=(\d+)\.o\.(.+)$/);
		const [, exp2, sig2] = clients.a.cookie.match(/^session=(\d+)\.(.+)$/);
		const forged = [`session=${exp}.${sig}`, `session=${exp2}.o.${sig2}`, `session=${exp2}.${sig}`, `session=${exp}.o.${sig2}`];
		const tried = [];
		for (const cookie of forged) tried.push((await api(A, 'admin/state', { cookie })).status);
		check('a marked session cannot be made from a client\'s, or the reverse', tried.join() === '401,401,401,401', tried.join());
		const change = await api(A, 'admin/password', { method: 'PUT', cookie: inside.cookie, body: { current: clients.a.password, password: newPassword() } });
		check('it cannot change the client\'s password, even knowing it', change.status === 403 && /invite/.test(change.data.error)
			&& (await api(A, 'admin/login', { method: 'POST', body: { password: clients.a.password } })).status === 200);
		check('it is no session at another client or at the panel', (await api(B, 'admin/state', { cookie: inside.cookie })).status === 401
			&& (await api(P, 'owner/state', { cookie: inside.cookie.replace('session=', 'owner_session=') })).status === 401);
		await api(A, 'admin/logout-all', { method: 'POST', cookie: clients.a.cookie });
		check('the client\'s "log out on all devices" ends it', (await api(A, 'admin/state', { cookie: inside.cookie })).status === 401);
		clients.a.cookie = (await api(A, 'admin/login', { method: 'POST', body: { password: clients.a.password } })).cookie;

		await load();
		const text = JSON.stringify(state);
		check('every entry is in the log, without its token', state.log.filter(l => l.action === 'open as client' && l.client_id === 'anna').length === 3
			&& ![token, raced, sha(token), sha(raced)].some(v => text.includes(v)));
		check('without an owner panel there is no such address', (await enter(A, token, { env: { ...env, OWNER_HOST: undefined } })).status === 404);
		forgetAttempts();
	}

	console.log('\nOwner panel: invites');
	{
		const made = await api(P, 'owner/clients/ben/invite', { method: 'POST', cookie: owner });
		const token = made.data.link.split('#invite=')[1];
		await load();
		check('an invite link for a client, as the script makes it', made.status === 200 && made.data.link.startsWith(`https://${B}/admin#invite=`)
			&& JSON.parse(setting(dbs.b, 'invite')).hash === sha(token) && client('ben').invite_expires === made.data.expires && client('ben').has_password === false);
		const second = await api(P, 'owner/clients/ben/invite', { method: 'POST', cookie: owner });
		const token2 = second.data.link.split('#invite=')[1];
		const password = newPassword();
		const use = t => api(B, 'admin/invite', { method: 'POST', body: { token: t, password } });
		check('a new one replaces the old', (await use(token)).status === 403 && (await use(token2)).status === 200);
		await load();
		check('used: the client has a password and a last login, the invite is gone', client('ben').has_password === true && client('ben').invite_expires === null && client('ben').last_login > Date.now() - 60000);
		const third = await api(P, 'owner/clients/ben/invite', { method: 'POST', cookie: owner });
		const cancelled = await api(P, 'owner/clients/ben/invite', { method: 'DELETE', cookie: owner });
		check('an open invite can be cancelled', cancelled.status === 200 && setting(dbs.b, 'invite') === null && (await use(third.data.link.split('#invite=')[1])).status === 403);
		await load();
		const text = JSON.stringify(state);
		check('invites are in the log, without tokens', state.log.filter(l => l.action === 'invite').length === 4 && ![token, token2, sha(token2)].some(v => text.includes(v)));
		forgetAttempts();
	}

	console.log('\nOwner panel: clients that left, and many clients');
	{
		const without = { ...env, CLIENTS: JSON.stringify({ [B]: list[B] }) };
		await load(without);
		check('a client taken out of CLIENTS is still listed, not connected, with its bills', state.clients.length === 2 && client('anna').connected === false
			&& client('anna').bills.length === 2 && client('anna').host === undefined && client('ben').connected === true);
		const gone = await patch('anna', { note: 'Left in spring' }, { env: without });
		check('its row can still be changed, and the answer says its site was not told', gone.data.ok === true && gone.data.published === false && /not connected/.test(gone.data.error));
		check('but it gets no invite and no entry', (await api(P, 'owner/clients/anna/invite', { method: 'POST', cookie: owner, env: without })).status === 409
			&& (await api(P, 'owner/clients/anna/entry', { method: 'POST', cookie: owner, env: without })).status === 409);

		// One more client than the panel reads in one go, each with its own database.
		const many = { ...env };
		const big = {};
		for (let i = 0; i <= MAX_CLIENTS; i++) {
			big[`c${i}.example.com`] = { id: `c${i}`, db: `DB_C${i}`, photos: `PHOTOS_C${i}` };
			many[`DB_C${i}`] = fakeD1(memory());
			many[`PHOTOS_C${i}`] = bucket();
		}
		many.CLIENTS = JSON.stringify(big);
		// Every one of them has a finished month to bill, so the load also has bills to store and publish.
		for (let i = 0; i < MAX_CLIENTS; i++) many[`DB_C${i}`].prepare('INSERT INTO storage_days (day, bytes, closing) VALUES (?, 1e9, 1e9)').bind(`${month(-1)}-02`).run();
		const first = await load(many);
		const firstCalls = first.calls;
		const shown = state.clients.filter(c => c.connected);
		check(`${MAX_CLIENTS + 1} clients: ${MAX_CLIENTS} are read, the last is listed as not loaded, and the panel says so`, first.status === 200 && shown.length === MAX_CLIENTS + 1
			&& shown.filter(c => !c.error).length === MAX_CLIENTS && /Not loaded/.test(shown.at(-1).error) && /can read 40/.test(state.over), `${shown.length} ${state.over}`);
		check('that load stays within 50 database calls', firstCalls <= 50, `${firstCalls} calls`);
		const waiting = shown.filter(c => c.unpublished).length;
		check('what could not be published within them is said, and published by the next load', waiting > 0 && shown.filter(c => c.bills.length === 1).length === MAX_CLIENTS, `${waiting} waiting`);
		const second = await load(many);
		check('the next load publishes the rest without extra calls', state.clients.filter(c => c.unpublished).length === 0 && second.calls === MAX_CLIENTS + 2
			&& one(dbs.owner, "SELECT COUNT(*) AS n FROM bills WHERE client_id LIKE 'c%'").n === MAX_CLIENTS, `${second.calls} calls`);
	}

	await runNewClientChecks(check);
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
