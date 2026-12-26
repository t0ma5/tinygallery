#!/usr/bin/env node
// API checks against a running local copy: start `npx wrangler pages dev public --port 8788` in one terminal,
// then `npm test` in another. Reads ADMIN_PASSWORD from .dev.vars. Never point this at a live site:
// it creates and deletes albums, a folder and photos, and logs every admin session out at the end.
// It only removes what it created itself.
import { readFileSync } from 'node:fs';
import { price, billingMonths } from '../lib/billing.js';
import { runLibChecks } from './test-lib.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:8788';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) {
	console.error('Only for a local server (http://127.0.0.1 or http://localhost).');
	process.exit(1);
}
const PASSWORD = readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').match(/^ADMIN_PASSWORD=(.*)$/m)?.[1]?.trim();
if (!PASSWORD) throw new Error('ADMIN_PASSWORD missing in .dev.vars');

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
	if (ok) passed++;
	else failures.push(`${name}${detail ? ` (${detail})` : ''}`);
	console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${!ok && detail ? ` (${detail})` : ''}`);
}

// Cookie jars: the admin, and a visitor.
const jars = { admin: new Map(), visitor: new Map() };
async function req(path, { method = 'GET', body, jar = 'admin', headers = {}, raw } = {}) {
	const h = { ...headers };
	const cookies = jars[jar] ? [...jars[jar]].map(([k, v]) => `${k}=${v}`).join('; ') : '';
	if (cookies) h.cookie = cookies;
	if (body !== undefined && !raw) h['content-type'] = 'application/json';
	if (path.startsWith('/api/admin/') && method !== 'GET' && !('x-admin' in h)) h['x-admin'] = '1';
	const res = await fetch(BASE + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
	for (const c of res.headers.getSetCookie?.() || []) {
		const [pair] = c.split(';');
		const [k, v] = pair.split('=');
		if (jars[jar]) v ? jars[jar].set(k, v) : jars[jar].delete(k);
	}
	const type = res.headers.get('content-type') || '';
	return { status: res.status, data: type.includes('json') ? await res.json() : null };
}
const admin = (path, opts) => req(`/api/admin/${path}`, opts);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A "photo": any bytes pass, the server stores what the browser made. Each one gets its own fingerprint.
// The admin page makes the key itself, uploads the three files, then saves photos in batches.
const newKey = () => Array.from({ length: 20 }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 62)]).join('');
async function uploadFiles(name) {
	const key = newKey();
	for (const size of ['t', 'd', 'o']) {
		await admin(`upload/${key}/${size}`, {
			method: 'PUT', raw: new Uint8Array(64).fill(size.charCodeAt(0)),
			headers: { 'content-type': 'image/jpeg', ...(size === 'o' ? { 'x-name': encodeURIComponent(name) } : {}) },
		});
	}
	return key;
}
const save = (albumId, photos) => admin(`albums/${albumId}/photos`, { method: 'POST', body: { photos } });
// One photo uploaded and saved; answers like a single save did: { status, data: the photo or its result }.
async function addPhoto(albumId, name, hash) {
	const key = await uploadFiles(name);
	const r = await save(albumId, [{ key, w: 1200, h: 800, hash }]);
	return { status: r.status, data: r.data?.photos?.[0] ?? r.data };
}
const hashOf = n => n.toString(16).padStart(64, '0');
const stamp = Date.now().toString(36);
const created = { albums: [], folder: null };

try {
	// First the checks that need no server (see test-lib.mjs): failures partway, races, 10,000 photos, call counts.
	await runLibChecks(check);

	console.log(`\nTesting ${BASE}\n`);

	console.log('Billing math');
	const p = (bytes, rate) => { const r = price(bytes, rate, 25.5); return `${r.gb} ${r.net}+${r.tax}=${r.total}`; };
	check('3.38 GB at €0.15: 4 GB, €0.76', p(3.38e9, 0.15) === '4 60+16=76', p(3.38e9, 0.15));
	check('4.1 GB at €0.15: 5 GB, €0.95', p(4.1e9, 0.15) === '5 75+20=95', p(4.1e9, 0.15));
	check('4.1 GB at €0.20: 5 GB, €1.26', p(4.1e9, 0.20) === '5 100+26=126', p(4.1e9, 0.20));
	check('exactly 3 GB stays 3 GB', price(3e9, 0.15, 25.5).gb === 3);
	const cfg = { vat: 25.5, rates: [{ from: '2026-11', per_gb: 0.15 }, { from: '2027-01', per_gb: 0.2 }] };
	const rows = billingMonths(cfg, [{ day: '2026-11-30', bytes: 3.38e9 }, { day: '2026-12-15', bytes: 4.1e9 }, { day: '2026-12-25', bytes: 3.5e9 }], '2027-01-10');
	const byMonth = Object.fromEntries(rows.map(r => [r.month, r]));
	check('month peak is its highest day', byMonth['2026-12'].gb === 5 && byMonth['2026-12'].peak.day === '2026-12-15');
	check('a month starts from the size before it', byMonth['2027-01'].peak.carried && byMonth['2027-01'].gb === 4 && byMonth['2027-01'].per_gb === 0.2);
	check('newest month first, current marked', rows[0].month === '2027-01' && rows[0].current && rows.length === 3);
	console.log('');

	console.log('Admin login');
	check('state needs login', (await admin('state', { jar: null })).status === 401);
	check('wrong password refused', (await req('/api/admin/login', { method: 'POST', body: { password: 'wrong' }, jar: null })).status === 401);
	check('login works', (await req('/api/admin/login', { method: 'POST', body: { password: PASSWORD } })).status === 200);
	check('writes need the x-admin header', (await admin('albums', { method: 'POST', body: { title: 'x' }, headers: { 'x-admin': '0' } })).status === 400);

	console.log('\nAlbums, uploads and stored counts');
	const pub = (await admin('albums', { method: 'POST', body: { title: `Test public ${stamp}`, hidden: false } })).data;
	const hid = (await admin('albums', { method: 'POST', body: { title: `Test hidden ${stamp}`, hidden: true } })).data;
	created.albums.push(pub.id, hid.id);
	const p1 = await addPhoto(pub.id, 'one.jpg', hashOf(1));
	const p2 = await addPhoto(pub.id, 'two.jpg', hashOf(2));
	await addPhoto(hid.id, 'hidden.jpg', hashOf(3));
	check('upload finishes', p1.status === 200 && p2.status === 200, `${p1.status}/${p2.status}`);
	const dup = await addPhoto(pub.id, 'again.jpg', hashOf(1));
	check('same file twice in an album is refused', dup.data?.duplicate === true);
	check('refused duplicate files are removed', (await req(`/img/${dup.data.key}/t?fresh=${stamp}`, { jar: 'visitor' })).status === 404);
	const other = await addPhoto(hid.id, 'again.jpg', hashOf(1));
	check('same file in another album is allowed', other.status === 200 && other.data?.id > 0);

	// Batched save: several photos in one request, in the order sent, and a repeated save answers the same photos.
	const keys = [await uploadFiles('b1.jpg'), await uploadFiles('b2.jpg'), await uploadFiles('b3.jpg')];
	const batch = keys.map((key, n) => ({ key, w: 1000, h: 1500, hash: hashOf(10 + n) }));
	batch.push({ key: newKey(), w: 10, h: 10 }); // no files uploaded
	const got = (await save(hid.id, batch)).data?.photos || [];
	check('batch save adds photos in order', got.length === 4 && got.slice(0, 3).every((p, n) => p.key === keys[n] && p.id > 0)
		&& got[0].id < got[1].id && got[1].id < got[2].id, JSON.stringify(got).slice(0, 200));
	check('batch save reports a photo without files', Boolean(got[3]?.error) && !got[3]?.id);
	const again = await save(hid.id, batch.slice(0, 3));
	check('repeated batch save answers the same photos', again.data?.photos?.map(p => p.id).join() === got.slice(0, 3).map(p => p.id).join());
	check('batch over 15 refused', (await save(hid.id, Array.from({ length: 16 }, () => ({ key: newKey(), w: 1, h: 1 })))).status === 400);
	check('key of another album not taken', (await save(pub.id, [{ key: keys[0], w: 1, h: 1 }])).data?.photos?.[0]?.error === 'Key already used');
	let st = (await admin('state')).data;
	check('stored photo count', st.albums.find(a => a.id === pub.id)?.count === 2);

	// Storage: a recount records today's size; a later save adds its files' sizes to it.
	const counted = (await admin('storage', { method: 'POST' })).data;
	await addPhoto(hid.id, 'size.jpg', hashOf(20));
	st = (await admin('state')).data;
	check('recount clears the daily recount flag', st.storageStale === false);
	check('a save adds its files to the counted storage', st.storage.bytes === counted.bytes + 3 * 64, `${counted.bytes} -> ${st.storage.bytes}`);
	const bill = await admin('billing');
	if (st.billing) {
		const now = bill.data?.months?.find(m => m.current);
		check('billing shows this month with today\'s size', now?.peak?.bytes >= st.storage.bytes, JSON.stringify(now));
	} else {
		check('billing off without BILLING', bill.status === 404);
	}
	const home = (await req('/api/home', { jar: 'visitor' })).data;
	check('public album on the home page', home.albums.some(a => a.slug === pub.slug && a.count === 2));
	check('hidden album not on the home page', !home.albums.some(a => a.slug === hid.slug));
	check('hidden album closed to visitors', (await req(`/api/album/${hid.slug}`, { jar: 'visitor' })).status === 404);
	check('hidden album open to the admin', (await req(`/api/album/${hid.slug}`)).status === 200);
	check('photo files served', (await req(`/img/${p1.data.key}/t`, { jar: 'visitor' })).status === 200);

	console.log('\nPrivate folders');
	const folder = (await admin('folders', { method: 'POST', body: { title: `Test folder ${stamp}` } })).data;
	created.folder = folder.id;
	const inf = (await admin('albums', { method: 'POST', body: { title: `Test in folder ${stamp}`, folder_id: folder.id } })).data;
	created.albums.push(inf.id);
	const p4 = await addPhoto(inf.id, 'client.jpg', hashOf(4));
	check('folder album closed without the link', (await req(`/api/album/${inf.slug}`, { jar: 'visitor' })).status === 404);
	check('folder album open with the link', (await req(`/api/album/${inf.slug}?f=${folder.token}`, { jar: 'visitor' })).status === 200);
	check('folder page lists its album', (await req(`/api/f/${folder.token}`, { jar: 'visitor' })).data?.albums?.length === 1);
	await sleep(300);
	st = (await admin('state')).data;
	check('folder "last opened" recorded', !!st.folders.find(f => f.id === folder.id)?.last_viewed_at);

	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { password: 'test1234' } });
	check('password locks the folder', (await req(`/api/f/${folder.token}`, { jar: 'visitor' })).status === 401);
	check('wrong folder password refused', (await req(`/api/f/${folder.token}/unlock`, { method: 'POST', body: { password: 'nope' }, jar: 'visitor' })).status === 401);
	check('right folder password unlocks', (await req(`/api/f/${folder.token}/unlock`, { method: 'POST', body: { password: 'test1234' }, jar: 'visitor' })).status === 200);
	check('unlocked folder opens', (await req(`/api/f/${folder.token}`, { jar: 'visitor' })).status === 200);
	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { expires_at: '2000-01-01' } });
	check('expired link answers 410', (await req(`/api/f/${folder.token}`, { jar: 'visitor' })).status === 410);
	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { expires_at: null, downloads_off: true } });
	check('downloads off blocks originals', (await req(`/img/${p4.data.key}/o?dl`, { jar: 'visitor' })).status === 403);
	check('downloads off still shows photos', (await req(`/img/${p4.data.key}/d`, { jar: 'visitor' })).status === 200);
	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { downloads_off: false } });
	check('downloads on serves originals', (await req(`/img/${p4.data.key}/o?dl`, { jar: 'visitor' })).status === 200);

	console.log('\nFavourites');
	const client = 'TestClient' + 'abcdef';
	await req(`/api/f/${folder.token}/favorites`, { method: 'POST', body: { client, key: p4.data.key, on: true, name: 'Tester' }, jar: 'visitor' });
	check('favourite saved', (await req(`/api/f/${folder.token}/favorites?client=${client}`, { jar: 'visitor' })).data?.keys?.length === 1);
	// Deleted and brought back, as a photo and with its whole album: the favourite and its name are still there.
	const picks = async () => (await admin(`folders/${folder.id}/favorites`)).data?.photos?.map(p => `${p.key} ${p.clients}`).join();
	const pickedBefore = await picks();
	const favDeleted = await admin('photos/delete', { method: 'POST', body: { ids: [p4.data.id] } });
	const picksGone = await picks();
	const favUndone = await admin('trash/restore', { method: 'POST', body: { ids: favDeleted.data?.trash } });
	check('undo brings a favourite back with its photo', pickedBefore.includes('Tester') && picksGone === '' && favUndone.data?.restored === 1 && (await picks()) === pickedBefore, `${pickedBefore} / ${await picks()}`);
	const albumGone = await admin(`albums/${inf.id}`, { method: 'DELETE' });
	check('and with its album', (await admin(`trash/${albumGone.data?.trash}/restore`, { method: 'POST' })).status === 200 && (await picks()) === pickedBefore, await picks());
	await admin(`albums/${inf.id}`, { method: 'PATCH', body: { folder_id: null, hidden: true } });
	check('favourites go when the album leaves the folder', (await admin(`folders/${folder.id}/favorites`)).data?.photos?.length === 0);
	await admin(`albums/${inf.id}`, { method: 'PATCH', body: { folder_id: folder.id, hidden: false } });

	console.log('\nMove and trash');
	await admin('photos/move', { method: 'POST', body: { ids: [p2.data.id], album_id: inf.id } });
	st = (await admin('state')).data;
	check('move updates both counts', st.albums.find(a => a.id === pub.id)?.count === 1 && st.albums.find(a => a.id === inf.id)?.count === 2);
	await admin('photos/delete', { method: 'POST', body: { ids: [p1.data.id] } });
	st = (await admin('state')).data;
	const photoItem = st.trash.find(t => t.kind === 'photo' && t.key === p1.data.key);
	check('deleted photo is in the trash', !!photoItem);
	check('deleted photo leaves the count', st.albums.find(a => a.id === pub.id)?.count === 0);
	check('trashed original not served', (await req(`/img/${p1.data.key}/o?dl`, { jar: 'visitor' })).status === 403);
	check('photo restores', (await admin(`trash/${photoItem.id}/restore`, { method: 'POST' })).status === 200);
	st = (await admin('state')).data;
	check('restored photo counts again', st.albums.find(a => a.id === pub.id)?.count === 1);

	await admin(`albums/${inf.id}`, { method: 'DELETE' });
	st = (await admin('state')).data;
	const albumItem = st.trash.find(t => t.kind === 'album' && t.title === `Test in folder ${stamp}`);
	check('deleted album is in the trash with its photos', albumItem?.photos === 2);
	check('deleted album is gone from its folder', (await req(`/api/album/${inf.slug}?f=${folder.token}`, { jar: 'visitor' })).status === 404);
	check('album restores', (await admin(`trash/${albumItem.id}/restore`, { method: 'POST' })).status === 200);
	st = (await admin('state')).data;
	const back = st.albums.find(a => a.slug === inf.slug);
	check('restored album keeps its address, folder and photos', back?.folder_id === folder.id && back?.count === 2);

	console.log('\nOriginals of hidden albums and expired folders');
	const hiddenKey = (await admin(`albums/${hid.id}`)).data.photos[0].key;
	check('hidden album: no original for a visitor', (await req(`/img/${hiddenKey}/o?dl`, { jar: null })).status === 403);
	check('hidden album: display copy still served', (await req(`/img/${hiddenKey}/d`, { jar: null })).status === 200);
	check('hidden album: the admin gets the original', (await req(`/img/${hiddenKey}/o?dl`)).status === 200);
	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { expires_at: '2000-01-01' } });
	check('expired folder: no original for a visitor', (await req(`/img/${p2.data.key}/o?dl`, { jar: 'visitor' })).status === 403);
	check('expired folder: the admin gets the original', (await req(`/img/${p2.data.key}/o?dl`)).status === 200);
	await admin(`folders/${folder.id}`, { method: 'PATCH', body: { expires_at: null } });
	check('folder open again: original served', (await req(`/img/${p2.data.key}/o?dl`, { jar: 'visitor' })).status === 200);

	console.log('\nBulk actions with a few hundred photos');
	const N = 240;
	const bulkA = (await admin('albums', { method: 'POST', body: { title: `Test bulk ${stamp}`, hidden: true } })).data;
	const bulkB = (await admin('albums', { method: 'POST', body: { title: `Test bulk target ${stamp}`, hidden: true } })).data;
	created.albums.push(bulkA.id, bulkB.id);
	let started = Date.now();
	for (let i = 0; i < N; i += 15) {
		const part = [];
		for (let n = i; n < Math.min(i + 15, N); n++) part.push({ key: await uploadFiles(`bulk-${stamp}-${n}.jpg`), w: 1200, h: 800, hash: hashOf(1000 + n) });
		await save(bulkA.id, part);
	}
	const photosOf = async id => (await admin(`albums/${id}`)).data.photos.map(p => p.id);
	const all = await photosOf(bulkA.id);
	check(`${N} photos uploaded in saves of 15`, all.length === N, `${all.length} photos, ${Date.now() - started} ms`);
	const reversed = [...all].reverse();
	started = Date.now();
	const ordered = await admin(`albums/${bulkA.id}/order`, { method: 'PUT', body: { ids: reversed } });
	check(`reorder ${N} photos`, ordered.status === 200 && (await photosOf(bulkA.id)).join() === reversed.join(), `${ordered.status}`);
	const reorderMs = Date.now() - started;
	const moving = reversed.slice(20, 120);
	started = Date.now();
	const moved = await admin('photos/move', { method: 'POST', body: { ids: moving, album_id: bulkB.id } });
	check('move 100 photos, in the order sent', moved.data?.moved === 100 && (await photosOf(bulkB.id)).join() === moving.join());
	const moveMs = Date.now() - started;
	const rest = await photosOf(bulkA.id);
	started = Date.now();
	const deleted = await admin('photos/delete', { method: 'POST', body: { ids: rest } });
	const deleteMs = Date.now() - started;
	st = (await admin('state')).data;
	const bulkTrash = st.trash.filter(t => t.kind === 'photo' && t.title?.startsWith(`bulk-${stamp}-`));
	check(`delete ${N - 100} photos in one request`, deleted.data?.deleted === N - 100 && bulkTrash.length === N - 100
		&& st.albums.find(a => a.id === bulkA.id)?.count === 0 && st.albums.find(a => a.id === bulkB.id)?.count === 100, JSON.stringify(deleted.data));
	const undone = await admin('trash/restore', { method: 'POST', body: { ids: deleted.data.trash } });
	check('undo brings them all back in one request, in their order', undone.data?.restored === N - 100 && (await photosOf(bulkA.id)).join() === rest.join(), JSON.stringify(undone.data));
	const back2 = await admin('photos/unmove', { method: 'POST', body: moved.data.undo });
	check('the move is taken back, to the same places', back2.status === 200 && (await photosOf(bulkA.id)).join() === reversed.join() && (await photosOf(bulkB.id)).length === 0);
	await admin('photos/move', { method: 'POST', body: { ids: moving, album_id: bulkB.id } });
	const deleted2 = await admin('photos/delete', { method: 'POST', body: { ids: rest } });
	bulkTrash.splice(0, bulkTrash.length, ...deleted2.data.trash.map(id => ({ id })));
	check('one of them restores', (await admin(`trash/${bulkTrash[0].id}/restore`, { method: 'POST' })).status === 200
		&& (await photosOf(bulkA.id)).length === 1);
	console.log(`      (reorder ${reorderMs} ms, move ${moveMs} ms, delete ${deleteMs} ms)`);

	console.log('\nRecount');
	const recount = (await admin('storage', { method: 'POST', body: {} })).data;
	check('recount removes nothing by itself', recount?.removed === 0 && recount?.leftover?.files >= 0, JSON.stringify(recount));
	check('trash still counts and is not stale', (await admin('state')).data.storageStale === false);
	await admin(`trash/${bulkTrash[1].id}`, { method: 'DELETE' });
	st = (await admin('state')).data;
	check('removing trash for good asks for a recount', st.storageStale === true);
	const lower = (await admin('storage', { method: 'POST', body: { ifStale: true } })).data;
	check('that recount is lower by the removed files', lower.bytes === recount.bytes - 3 * 64 && !lower.fresh, `${recount.bytes} -> ${lower.bytes}`);
	check('a second one is not needed', (await admin('storage', { method: 'POST', body: { ifStale: true } })).data.fresh === true);

	await admin('photos/delete', { method: 'POST', body: { ids: [p4.data.id] } });
	st = (await admin('state')).data;
	const purgeItem = st.trash.find(t => t.key === p4.data.key);
	await admin(`trash/${purgeItem.id}`, { method: 'DELETE' });
	check('"Delete now" removes the files', (await req(`/img/${p4.data.key}/t?fresh=${stamp}`, { jar: 'visitor' })).status === 404);

	console.log('\nSessions');
	const visitorCopy = new Map(jars.admin);
	await admin('logout-all', { method: 'POST' });
	jars.visitor = visitorCopy; // the old admin cookie, as another device would still have it
	check('log out on all devices ends other sessions', (await req('/api/admin/state', { jar: 'visitor' })).status === 401);
	await req('/api/admin/login', { method: 'POST', body: { password: PASSWORD } });
} finally {
	// Clean up only what this run made: albums go to the trash, then their trash items are purged.
	try {
		for (const id of created.albums) await admin(`albums/${id}`, { method: 'DELETE' });
		if (created.folder) await admin(`folders/${created.folder}`, { method: 'DELETE' });
		const st = (await admin('state')).data;
		const mine = (st?.trash || []).filter(t => t.title?.includes(stamp) || ['one.jpg', 'two.jpg', 'hidden.jpg', 'client.jpg'].includes(t.title) && t.deleted_at > Date.now() - 600000);
		for (const t of mine) await admin(`trash/${t.id}`, { method: 'DELETE' });
	} catch (e) {
		console.error('Cleanup failed:', e.message);
	}
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
	console.log(failures.map(f => `  - ${f}`).join('\n'));
	process.exit(1);
}
