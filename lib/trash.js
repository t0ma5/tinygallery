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

// The folder an album (a) is in, as kept in the trash: its id, and when it was made. SQLite gives the id of a deleted
// folder to the next new one, so the id alone could put things back into a stranger's folder.
const folderJson = "'folder_id', a.folder_id, 'folder_made', (SELECT created_at FROM folders WHERE id = a.folder_id)";

// Statements that move photos into the trash, one item per photo, and remove them everywhere. An item also keeps
// what else goes with the photo: its favourites (client, name, date), and whether it was the chosen cover of its
// album or folder. ids: photo ids. Run them as one batch; the first one answers the ids of the trash items.
export function trashPhotoStatements(env, ids) {
	const list = JSON.stringify(ids);
	const these = 'IN (SELECT value FROM json_each(?1))';
	return [
		env.DB.prepare(`INSERT INTO trash (kind, title, data, keys, deleted_at)
			SELECT 'photo', p.name,
				json_object('photo', ${photoJson('p')}, 'album', json_object('id', a.id, 'slug', a.slug, 'title', a.title, 'made', a.created_at, ${folderJson}),
					'album_cover', a.cover_photo_id IS p.id,
					'folder_cover', EXISTS (SELECT 1 FROM folders WHERE id = a.folder_id AND cover_photo_id = p.id),
					'favorites', json((SELECT json_group_array(json_array(client, name, created_at)) FROM favorites
						WHERE photo_id = p.id AND folder_id = a.folder_id))),
				json_array(p.key), ?2
			FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.id ${these} RETURNING id`).bind(list, Date.now()),
		env.DB.prepare(`DELETE FROM favorites WHERE photo_id ${these}`).bind(list),
		env.DB.prepare(`UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id ${these}`).bind(list),
		env.DB.prepare(`UPDATE folders SET cover_photo_id = NULL WHERE cover_photo_id ${these}`).bind(list),
		env.DB.prepare(`DELETE FROM photos WHERE id ${these}`).bind(list),
	];
}

// Statements that move an album with all its photos into the trash as one item, with their favourites and the
// covers. Run them as one batch; the first one answers the id of the trash item, or no row when the album does not
// exist. A trash item is one database value of at most 2 MB, which is an album of about 8,000 photos (fewer with
// thousands of favourites): a bigger one makes the batch fail and nothing changes.
export function trashAlbumStatements(env, id) {
	return [
		env.DB.prepare(`INSERT INTO trash (kind, title, data, keys, deleted_at)
			SELECT 'album', a.title,
				json_object(
					'album', json_object('id', a.id, 'slug', a.slug, 'title', a.title, 'date', a.date, ${folderJson},
						'hidden', a.hidden, 'cover_photo_id', a.cover_photo_id, 'sort', a.sort, 'downloads_off', a.downloads_off,
						'views', a.views, 'downloads', a.downloads, 'created_at', a.created_at),
					'photos', json((SELECT json_group_array(${photoJson('p')}) FROM (SELECT * FROM photos WHERE album_id = a.id ORDER BY sort, id) p)),
					'cover_key', (SELECT key FROM photos WHERE id = a.cover_photo_id AND album_id = a.id),
					'folder_cover_key', (SELECT p.key FROM folders f JOIN photos p ON p.id = f.cover_photo_id
						WHERE f.id = a.folder_id AND p.album_id = a.id),
					'favorites', json((SELECT json_group_array(json_array(v.client, v.name, v.created_at, p.key))
						FROM photos p JOIN favorites v ON v.photo_id = p.id WHERE p.album_id = a.id AND v.folder_id = a.folder_id))),
				(SELECT json_group_array(key) FROM (SELECT key FROM photos WHERE album_id = a.id ORDER BY sort, id)),
				?2
			FROM albums a WHERE a.id = ?1 RETURNING id`).bind(id, Date.now()),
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

// Favourites back on their photos, from the trash items t that where picks (it uses ?1). key: SQL for the photo's key.
// Only while the album is still in the folder they were picked in: another folder is for other people.
// The folder is read once per item (MATERIALIZED), not again for every favourite: an album's item can be 2 MB.
const favoritesBack = (where, key) => `WITH t AS MATERIALIZED (SELECT data, json_extract(data, '$.album.folder_id') AS folder,
		json_extract(data, '$.album.folder_made') AS made FROM trash t WHERE ${where})
	INSERT OR IGNORE INTO favorites (folder_id, photo_id, client, name, created_at)
	SELECT f.id, p.id, json_extract(v.value, '$[0]'), json_extract(v.value, '$[1]'), json_extract(v.value, '$[2]')
	FROM t CROSS JOIN json_each(t.data, '$.favorites') v
		CROSS JOIN photos p ON p.key = ${key}
		JOIN albums a ON a.id = p.album_id
		JOIN folders f ON f.id = a.folder_id AND f.id = t.folder AND f.created_at = t.made`;

// Puts deleted photos back (ids: trash items), any number up to a request's worth, in one batch: with their place in
// the album, their favourites, and as the cover they were when no other one was chosen since. A photo whose album is
// gone stays in the trash. Answers how many were restored.
export async function restorePhotos(env, ids) {
	const list = JSON.stringify(ids);
	const picked = "t.kind = 'photo' AND t.id IN (SELECT value FROM json_each(?1))";
	const key = "json_extract(t.data, '$.photo.key')";
	const oldId = "json_extract(t.data, '$.photo.id')";
	// The same album must still exist, or a photo would land in another one: a new album can get the id and the address
	// of a deleted one, so the time it was made must fit too. (Older items lack it: the album must then be older than
	// the item.)
	const album = `a.id = json_extract(t.data, '$.album.id') AND a.slug = json_extract(t.data, '$.album.slug')
		AND CASE WHEN json_extract(t.data, '$.album.made') IS NULL THEN a.created_at <= datetime(t.deleted_at / 1000, 'unixepoch')
			ELSE a.created_at = json_extract(t.data, '$.album.made') END`;
	const from = `FROM trash t JOIN albums a ON ${album} WHERE ${picked}`;
	const values = photoValues("json_extract(t.data, '$.photo')");
	const done = await env.DB.batch([
		// Two steps, as for an album: first the photos whose old id is still free, with that id (home covers point at
		// it), then the others with new ids.
		env.DB.prepare(`${photoInsert} SELECT ${oldId}, a.id, ${values} ${from}
			AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = ${oldId})`).bind(list),
		env.DB.prepare(`${photoInsert} SELECT NULL, a.id, ${values} ${from}
			AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.key = ${key})`).bind(list),
		env.DB.prepare(favoritesBack(picked, key)).bind(list),
		env.DB.prepare(`UPDATE albums SET cover_photo_id = c.photo
			FROM (SELECT p.album_id AS album, MAX(p.id) AS photo FROM trash t JOIN photos p ON p.key = ${key}
				WHERE ${picked} AND json_extract(t.data, '$.album_cover') = 1 GROUP BY p.album_id) c
			WHERE albums.id = c.album AND albums.cover_photo_id IS NULL`).bind(list),
		env.DB.prepare(`UPDATE folders SET cover_photo_id = c.photo
			FROM (SELECT a.folder_id AS folder, json_extract(t.data, '$.album.folder_made') AS made, MAX(p.id) AS photo
				FROM trash t JOIN photos p ON p.key = ${key} JOIN albums a ON a.id = p.album_id
				WHERE ${picked} AND json_extract(t.data, '$.folder_cover') = 1
					AND a.folder_id = json_extract(t.data, '$.album.folder_id') GROUP BY a.folder_id, made) c
			WHERE folders.id = c.folder AND folders.created_at = c.made AND folders.cover_photo_id IS NULL`).bind(list),
		env.DB.prepare(`DELETE FROM trash WHERE id IN (SELECT t.id ${from})`).bind(list),
	]);
	return done.at(-1).meta.changes;
}

// Puts a trash item back. Returns an error message, or null when restored.
// The whole restore is one batch: it happens completely or not at all, and the trash item goes in the same
// step. So a restore that fails leaves the item in the trash and nothing else, and can simply be tried again.
export async function restore(env, id) {
	const item = await env.DB.prepare(`SELECT kind, deleted_at, json_extract(data, '$.album') AS album,
			(SELECT p.album_id FROM json_each(trash.keys) j JOIN photos p ON p.key = j.value LIMIT 1) AS live_album
		FROM trash WHERE id = ?`).bind(id).first();
	if (!item) return 'Not in the trash any more';
	const a = JSON.parse(item.album);
	const drop = env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(id);

	if (item.kind === 'photo') {
		return (await restorePhotos(env, [id])) ? null : `Its album "${a.title}" is gone. Restore the album first.`;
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

	// What else went with its photos: favourites, and the cover of its folder when no other was chosen since.
	const extras = [
		env.DB.prepare(favoritesBack('t.id = ?1', "json_extract(v.value, '$[3]')")).bind(id),
		env.DB.prepare(`UPDATE folders SET cover_photo_id = c.photo
			FROM (SELECT a.folder_id AS folder, json_extract(t.data, '$.album.folder_made') AS made, p.id AS photo
				FROM trash t JOIN photos p ON p.key = json_extract(t.data, '$.folder_cover_key') JOIN albums a ON a.id = p.album_id
				WHERE t.id = ?1 AND a.folder_id = json_extract(t.data, '$.album.folder_id')) c
			WHERE folders.id = c.folder AND folders.created_at = c.made AND folders.cover_photo_id IS NULL`).bind(id),
	];

	// Some of its photos are in an album already: an earlier restore stopped partway (older versions restored in
	// several steps). The rest go into that same album, so no second, empty album appears.
	if (item.live_album !== null) {
		await env.DB.batch([...photosBack('?2', item.live_album), ...extras, drop]);
		return null;
	}

	// Same id and address when still free; a folder that was deleted meanwhile makes it hidden.
	let slug = a.slug;
	for (let i = 2; await env.DB.prepare('SELECT 1 FROM albums WHERE slug = ?').bind(slug).first(); i++) slug = `${slugify(a.title)}-${i}`;
	// (Older items lack folder_made: the folder must then be older than the item, or it is a new one with the old id.)
	const folderOk = a.folder_id === null || !!(await env.DB.prepare(`SELECT 1 FROM folders WHERE id = ?1
			AND CASE WHEN ?2 IS NULL THEN created_at <= datetime(?3 / 1000, 'unixepoch') ELSE created_at = ?2 END`)
		.bind(a.folder_id, a.folder_made ?? null, item.deleted_at).first());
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
		...extras,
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
