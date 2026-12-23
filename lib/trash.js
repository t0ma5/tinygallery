// Trash: deleted photos and albums stay 7 days with their files, so a wrong click can be undone.
// A trash row holds the deleted database rows as JSON and the R2 file prefixes to remove when it is purged.
// Pages Functions have no scheduled jobs, so old items are purged whenever the admin page loads.
//
// Everything here works on many rows inside the database (json_each over one JSON parameter, JSON built by
// SQLite), in one batch per action: a request has few database calls and little CPU time to spend on the free
// plan, and one batch is all or nothing, so an action that fails partway leaves nothing half done.
import { slugify } from './util.js';

export const TRASH_DAYS = 7;

// The three R2 files of a photo: thumb, display and original.
export const filesOf = key => [`${key}/t`, `${key}/d`, `${key}/o`];

// A photo row as JSON, as kept in the trash. p: the table alias.
const photoJson = p => `json_object('id', ${p}.id, 'album_id', ${p}.album_id, 'key', ${p}.key, 'name', ${p}.name,
	'w', ${p}.w, 'h', ${p}.h, 'sort', ${p}.sort, 'taken_at', ${p}.taken_at, 'hash', ${p}.hash, 'created_at', ${p}.created_at)`;

// Statements that move photos into the trash, one item per photo, and remove them everywhere.
// ids: photo ids. Run them as one batch.
export function trashPhotoStatements(env, ids) {
	const list = JSON.stringify(ids);
	const these = 'IN (SELECT value FROM json_each(?1))';
	return [
		env.DB.prepare(`INSERT INTO trash (kind, title, data, keys, deleted_at)
			SELECT 'photo', p.name,
				json_object('photo', ${photoJson('p')}, 'album', json_object('id', a.id, 'slug', a.slug, 'title', a.title)),
				json_array(p.key), ?2
			FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.id ${these}`).bind(list, Date.now()),
		env.DB.prepare(`DELETE FROM favorites WHERE photo_id ${these}`).bind(list),
		env.DB.prepare(`UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id ${these}`).bind(list),
		env.DB.prepare(`UPDATE folders SET cover_photo_id = NULL WHERE cover_photo_id ${these}`).bind(list),
		env.DB.prepare(`DELETE FROM photos WHERE id ${these}`).bind(list),
	];
}

// Statements that move an album with all its photos into the trash as one item. Run them as one batch; the
// first one changes no row when the album does not exist. A trash item is one database value of at most
// 2 MB, which is an album of about 8,000 photos: a bigger one makes the batch fail and nothing changes.
export function trashAlbumStatements(env, id) {
	return [
		env.DB.prepare(`INSERT INTO trash (kind, title, data, keys, deleted_at)
			SELECT 'album', a.title,
				json_object(
					'album', json_object('id', a.id, 'slug', a.slug, 'title', a.title, 'date', a.date, 'folder_id', a.folder_id,
						'hidden', a.hidden, 'cover_photo_id', a.cover_photo_id, 'sort', a.sort, 'downloads_off', a.downloads_off,
						'views', a.views, 'downloads', a.downloads, 'created_at', a.created_at),
					'photos', json((SELECT json_group_array(${photoJson('p')}) FROM (SELECT * FROM photos WHERE album_id = a.id ORDER BY sort, id) p)),
					'cover_key', (SELECT key FROM photos WHERE id = a.cover_photo_id AND album_id = a.id)),
				(SELECT json_group_array(key) FROM (SELECT key FROM photos WHERE album_id = a.id ORDER BY sort, id)),
				?2
			FROM albums a WHERE a.id = ?1`).bind(id, Date.now()),
		env.DB.prepare('DELETE FROM favorites WHERE photo_id IN (SELECT id FROM photos WHERE album_id = ?)').bind(id),
		env.DB.prepare('UPDATE folders SET cover_photo_id = NULL WHERE cover_photo_id IN (SELECT id FROM photos WHERE album_id = ?)').bind(id),
		env.DB.prepare('DELETE FROM photos WHERE album_id = ?').bind(id),
		env.DB.prepare('DELETE FROM albums WHERE id = ?').bind(id),
	];
}

// Photo columns read from a trashed photo's JSON (v: SQL for that JSON), in the order photoInsert lists them.
const photoValues = v => `json_extract(${v}, '$.key'), json_extract(${v}, '$.name'), json_extract(${v}, '$.w'), json_extract(${v}, '$.h'),
	COALESCE(json_extract(${v}, '$.sort'), 0), json_extract(${v}, '$.taken_at'), json_extract(${v}, '$.hash'),
	COALESCE(json_extract(${v}, '$.created_at'), CURRENT_TIMESTAMP)`;

// OR IGNORE: a photo whose key is already in an album again stays where it is and is not added twice.
const photoInsert = 'INSERT OR IGNORE INTO photos (id, album_id, key, name, w, h, sort, taken_at, hash, created_at)';

// Puts a trash item back. Returns an error message, or null when restored.
// The whole restore is one batch: it happens completely or not at all, and the trash item goes in the same
// step. So a restore that fails leaves the item in the trash and nothing else, and can simply be tried again.
export async function restore(env, id) {
	const item = await env.DB.prepare(`SELECT kind, json_extract(data, '$.album') AS album,
			(SELECT p.album_id FROM json_each(trash.keys) j JOIN photos p ON p.key = j.value LIMIT 1) AS live_album
		FROM trash WHERE id = ?`).bind(id).first();
	if (!item) return 'Not in the trash any more';
	const a = JSON.parse(item.album);
	const drop = env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(id);

	if (item.kind === 'photo') {
		// The same album must still exist (id and address), or the photo would land in a stranger's album.
		const album = await env.DB.prepare('SELECT id FROM albums WHERE id = ? AND slug = ?').bind(a.id, a.slug).first();
		if (!album) return `Its album "${a.title}" is gone. Restore the album first.`;
		// Keeps the old photo id when it is still free, so links to it from covers can be restored.
		await env.DB.batch([
			env.DB.prepare(`${photoInsert}
				SELECT CASE WHEN EXISTS (SELECT 1 FROM photos WHERE id = json_extract(t.data, '$.photo.id')) THEN NULL
					ELSE json_extract(t.data, '$.photo.id') END, ?2, ${photoValues("json_extract(t.data, '$.photo')")}
				FROM trash t WHERE t.id = ?1`).bind(id, album.id),
			drop,
		]);
		return null;
	}

	// Photos back into the album (album: SQL for its id, using ?2). Two steps, so no photo is lost to a clash of
	// ids: first the photos whose old id is still free, with that id, then the others with new ids.
	const photosBack = (album, value) => [
		env.DB.prepare(`${photoInsert}
			SELECT json_extract(j.value, '$.id'), ${album}, ${photoValues('j.value')}
			FROM trash t, json_each(t.data, '$.photos') j
			WHERE t.id = ?1 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = json_extract(j.value, '$.id'))`).bind(id, value),
		env.DB.prepare(`${photoInsert}
			SELECT NULL, ${album}, ${photoValues('j.value')}
			FROM trash t, json_each(t.data, '$.photos') j
			WHERE t.id = ?1 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.key = json_extract(j.value, '$.key'))`).bind(id, value),
	];

	// Some of its photos are in an album already: an earlier restore stopped partway (older versions restored in
	// several steps). The rest go into that same album, so no second, empty album appears.
	if (item.live_album !== null) {
		await env.DB.batch([...photosBack('?2', item.live_album), drop]);
		return null;
	}

	// Same id and address when still free; a folder that was deleted meanwhile makes it hidden.
	let slug = a.slug;
	for (let i = 2; await env.DB.prepare('SELECT 1 FROM albums WHERE slug = ?').bind(slug).first(); i++) slug = `${slugify(a.title)}-${i}`;
	const folderOk = a.folder_id === null || !!(await env.DB.prepare('SELECT 1 FROM folders WHERE id = ?').bind(a.folder_id).first());
	await env.DB.batch([
		env.DB.prepare(`
			INSERT INTO albums (id, slug, title, date, folder_id, hidden, sort, downloads_off, views, downloads, created_at)
			VALUES (CASE WHEN EXISTS (SELECT 1 FROM albums WHERE id = ?) THEN NULL ELSE ? END, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.bind(a.id, a.id, slug, a.title, a.date, folderOk ? a.folder_id : null, folderOk ? a.hidden : 1,
				a.sort, a.downloads_off, a.views, a.downloads, a.created_at),
		...photosBack('(SELECT id FROM albums WHERE slug = ?2)', slug),
		env.DB.prepare(`UPDATE albums SET cover_photo_id = (SELECT p.id FROM photos p
				WHERE p.album_id = albums.id AND p.key = (SELECT json_extract(data, '$.cover_key') FROM trash WHERE id = ?1))
			WHERE slug = ?2`).bind(id, slug),
		drop,
	]);
	return null;
}

// One purge removes at most this many photos' files (3 files each, 1,000 files per R2 call), so a request stays
// inside the free plan's calls. An item with more photos than this (a big album) is purged alone.
const PURGE_PHOTOS = 4000;

// Removes trash items for good, with their files: the ones given (ids), all of them (ids: 'all'), or the ones
// older than TRASH_DAYS (ids: null). Does one part per call when there is a lot; answers { removed, left }:
// items removed now and items still in the trash, so the caller can go on.
//
// Files of a photo that is in an album (again) are never removed: the key is checked against the photos in the
// same batch that takes the items out of the trash. The items go first and their files after: if a request stops
// between the two, the files are leftovers that the storage recount finds, and nothing in the trash or in an
// album points at a missing file.
export async function purge(env, { ids = null } = {}) {
	const where = ids === 'all' ? ''
		: ids ? 'WHERE id IN (SELECT value FROM json_each(?1))'
		: 'WHERE deleted_at < ?1';
	const select = env.DB.prepare(`SELECT id, json_array_length(keys) AS n FROM trash ${where} ORDER BY id LIMIT ${PURGE_PHOTOS}`);
	const { results } = await (ids === 'all' ? select
		: select.bind(ids ? JSON.stringify(ids) : Date.now() - TRASH_DAYS * 86400 * 1000)).all();
	const part = [];
	let photos = 0;
	for (const r of results) {
		if (part.length && photos + r.n > PURGE_PHOTOS) break;
		part.push(r.id);
		photos += r.n;
	}
	const left = () => env.DB.prepare('SELECT COUNT(*) AS n FROM trash');
	if (!part.length) return { removed: 0, left: (await left().first()).n };

	const these = JSON.stringify(part);
	const [gone, removed, , count] = await env.DB.batch([
		env.DB.prepare(`SELECT j.value AS key FROM trash t, json_each(t.keys) j
			WHERE t.id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.key = j.value)`).bind(these),
		env.DB.prepare('DELETE FROM trash WHERE id IN (SELECT value FROM json_each(?1))').bind(these),
		// The counted storage is too high from here on, until the next recount (see recountStorage).
		env.DB.prepare(`UPDATE settings SET value = json_set(value, '$.stale', 1, '$.purges', COALESCE(json_extract(value, '$.purges'), 0) + 1)
			WHERE key = 'storage'`),
		left(),
	]);
	const files = gone.results.flatMap(r => filesOf(r.key));
	for (let i = 0; i < files.length; i += 1000) await env.PHOTOS.delete(files.slice(i, i + 1000));
	return { removed: removed.meta.changes, left: count.results[0].n };
}
