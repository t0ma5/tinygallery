import {
	json, fail, notFound, randomToken,
	ownerPasswordMatches, ownerCookie, clearOwnerCookie, isOwner, tooManyAttempts, recordFailedAttempt,
} from '../../../lib/util.js';
import { withOwner } from '../../../lib/clients.js';
import {
	panel, updateClient, setRate, removeRate, markBill, makeInvite, cancelInvite, makeEntry, logLogin, logLogoutAll, isRefused,
} from '../../../lib/owner.js';

// The owner panel's API, /api/owner/*, on OWNER_HOST only (withOwner answers 404 on every other host, and
// everywhere when there is no owner panel). See lib/owner.js for what it does.
export const onRequest = withOwner(async ({ request, env, params }) => {
	const path = (params.path || []).join('/');
	const method = request.method;
	try {
		if (path === 'login' && method === 'POST') return await login(request, env);
		if (path === 'logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': clearOwnerCookie });
		if (!(await isOwner(request, env))) return fail('Not logged in', 401);
		// Cross-site forms cannot send custom headers, so this blocks CSRF on top of SameSite cookies.
		if (method !== 'GET' && request.headers.get('x-admin') !== '1') return fail('Bad request', 400);

		if (path === 'state' && method === 'GET') return json(await panel(env));
		// A new session epoch makes every owner cookie invalid, on all devices.
		if (path === 'logout-all' && method === 'POST') {
			await env.OWNER_DB.prepare(`INSERT INTO settings (key, value) VALUES ('session_epoch', ?)
				ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(randomToken(12)).run();
			await logLogoutAll(env);
			return json({ ok: true }, 200, { 'set-cookie': clearOwnerCookie });
		}

		const [res, id, sub, extra] = path.split('/');
		if (res !== 'clients' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id || '')) return notFound();
		const body = method === 'GET' || method === 'DELETE' ? {} : await request.json().catch(() => ({}));
		if (!sub && method === 'PATCH') return json(await updateClient(env, id, body));
		if (sub === 'rates' && !extra && method === 'PUT') return json(await setRate(env, id, body));
		if (sub === 'rates' && extra && method === 'DELETE') return json(await removeRate(env, id, extra));
		if (sub === 'bills' && extra && method === 'PUT') return json(await markBill(env, id, extra, Boolean(body.paid)));
		if (sub === 'invite' && !extra && method === 'POST') return json(await makeInvite(env, id));
		if (sub === 'invite' && !extra && method === 'DELETE') return json(await cancelInvite(env, id));
		if (sub === 'entry' && !extra && method === 'POST') return json(await makeEntry(env, id));
		return notFound();
	} catch (e) {
		if (isRefused(e)) return fail(e.message, e.status);
		console.error(e);
		return fail('Server error', 500);
	}
});

// Login attempts are counted in the owner's own database, with the same limit as a gallery's login.
async function login(request, env) {
	const attempts = { DB: env.OWNER_DB };
	const ip = request.headers.get('cf-connecting-ip') || 'local';
	if (await tooManyAttempts(attempts, ip)) return fail('Too many attempts. Try again in 15 minutes.', 429);
	const body = await request.json().catch(() => ({}));
	if (!(await ownerPasswordMatches(env, body.password))) {
		await recordFailedAttempt(attempts, ip);
		return fail('Wrong password', 401);
	}
	await logLogin(env);
	return json({ ok: true }, 200, { 'set-cookie': await ownerCookie(env) });
}
