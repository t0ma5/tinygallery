import { downloadsAllowed } from '../../lib/data.js';
import { isAdmin } from '../../lib/util.js';
import { withClient } from '../../lib/clients.js';

// /img/<key>/<t|d|o>  thumb, display or original. Add ?dl to download the original.
// Keys are 20 random characters, so a photo can only be found through a page that lists it.
export const onRequestGet = withClient(async ({ params, request, env, waitUntil }) => {
	const [key, size] = params.path || [];
	if (!/^[A-Za-z0-9]{20}$/.test(key || '') || !['t', 'd', 'o'].includes(size)) {
		return new Response('Not found', { status: 404 });
	}
	const download = new URL(request.url).searchParams.has('dl');

	// Originals follow the album's and folder's download switch (it also limits zoom to the display copy), and
	// are not served from hidden albums or expired folders. Checked before the edge cache, so a switch takes
	// effect at once. The admin may still open them; the session is read only when a visitor would be refused.
	if (size === 'o') {
		const allowed = await downloadsAllowed(env, key);
		if (allowed === 'no' || (allowed === 'admin' && !(await isAdmin(request, env)))) {
			return new Response('The original of this photo is not available', { status: 403 });
		}
	}

	// Edge cache first: files never change under a key, so a cached copy saves an R2 read.
	// Downloads skip it so each one is counted.
	const cache = caches.default;
	if (!download) {
		const cached = await cache.match(request);
		if (cached) return cached;
	}

	const obj = await env.PHOTOS.get(`${key}/${size}`);
	if (!obj) return new Response('Not found', { status: 404 });

	const headers = new Headers();
	obj.writeHttpMetadata(headers);
	headers.set('etag', obj.httpEtag);
	headers.set('cache-control', 'public, max-age=31536000, immutable');
	// Files are served from the site's own address: never sniffed as another type, never run as a page.
	headers.set('x-content-type-options', 'nosniff');
	headers.set('content-security-policy', "default-src 'none'; sandbox");

	if (download) {
		// The database has the original file name, so downloads keep it even if R2 metadata is lost (copies, migrations).
		const row = await env.DB.prepare('SELECT name, album_id FROM photos WHERE key = ?').bind(key).first();
		const name = row?.name || obj.customMetadata?.name || `${key}.jpg`;
		const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
		headers.set('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
		headers.set('cache-control', 'private, no-store');
		if (row && request.method === 'GET') {
			waitUntil(env.DB.prepare('UPDATE albums SET downloads = downloads + 1 WHERE id = ?').bind(row.album_id).run());
		}
	}

	const response = new Response(obj.body, { headers });
	if (request.method === 'GET' && !download) waitUntil(cache.put(request, response.clone()));
	return response;
});

export const onRequestHead = onRequestGet;
