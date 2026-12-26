'use strict';

// The owner panel of a site with several clients: the front page of the hostname set as OWNER_HOST (README, "Owner
// panel"). The page itself is a static file and so exists on every hostname; its API, /api/owner, answers only
// on that one, and everything shown here comes from it.

const app = document.getElementById('app');
let S = null; // { clients, years, log, max_clients, over }

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

class LoginNeeded extends Error {}

async function api(path, { method = 'GET', body } = {}) {
	const headers = { 'x-admin': '1' };
	let payload;
	if (body !== undefined) {
		headers['content-type'] = 'application/json';
		payload = JSON.stringify(body);
	}
	const res = await fetch(`/api/owner/${path}`, { method, headers, body: payload });
	const data = await res.json().catch(() => ({}));
	if (res.status === 401 && path !== 'login') {
		renderLogin();
		throw new LoginNeeded();
	}
	if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
	return data;
}

function toast(message, long = false) {
	const el = Object.assign(document.createElement('div'), { className: 'toast', textContent: message });
	el.setAttribute('role', 'status');
	document.body.appendChild(el);
	setTimeout(() => el.remove(), long ? 9000 : 3500);
}

async function run(fn) {
	try { await fn(); } catch (e) { if (!(e instanceof LoginNeeded)) toast(e.message, true); }
}

/* Words and numbers */

const euros = cents => `€${(cents / 100).toFixed(2)}`;
const monthName = m => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayName = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const moment = ms => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
// Two decimals, or as many as the price has (up to four): €0.15, €0.07, €0.155.
const perGb = r => {
	const rounded = Math.round(Number(r) * 10000) / 10000;
	return `€${rounded.toFixed(Math.max(2, (String(rounded).split('.')[1] || '').length))}`;
};
// Decimal units like Cloudflare's dashboard and the billing: 1 GB = 1,000,000,000 bytes.
const formatBytes = bytes => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);
const limitText = bytes => (bytes >= 1e9 ? `${Number((bytes / 1e9).toFixed(2))} GB` : formatBytes(bytes));

function timeAgo(ms) {
	const min = Math.floor((Date.now() - ms) / 60000);
	if (min < 1) return 'just now';
	if (min < 60) return `${min}min ago`;
	const h = Math.floor(min / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

const STATUS = { active: 'Active', paused: 'Paused', closed: 'Closed' };
const statusBadge = c => `<span class="badge ${esc(c.status)}">${STATUS[c.status] || esc(c.status)}</span>`;

function storageText(c) {
	if (!c.storage) return c.limit_bytes ? `not counted yet · limit ${limitText(c.limit_bytes)}` : 'not counted yet';
	if (!c.limit_bytes) return formatBytes(c.storage.bytes);
	const percent = Math.floor((c.storage.bytes / c.limit_bytes) * 100);
	const used = c.storage.bytes >= 1e9 ? (c.storage.bytes / 1e9).toFixed(1) : formatBytes(c.storage.bytes);
	return `${used} of ${limitText(c.limit_bytes)} (${percent}%${percent >= 100 ? ', full' : percent >= 80 ? ', almost full' : ''})`;
}

const priceText = c => (c.price ? `${perGb(c.price.per_gb)} per GB + VAT ${c.price.vat}%` : 'no price set');

/* Login */

function renderLogin(message = '') {
	document.title = 'Tiny Gallery';
	app.innerHTML = `
		<main class="notice">
			<form class="login" id="login">
				<h1>Tiny Gallery</h1>
				<input class="field" type="password" id="password" autocomplete="current-password" placeholder="Password" aria-label="Password" required autofocus>
				<button class="btn-outline" type="submit">Log in</button>
				<p class="login-error" id="login-error" role="alert">${esc(message)}</p>
			</form>
		</main>`;
	document.getElementById('login').addEventListener('submit', async e => {
		e.preventDefault();
		try {
			await api('login', { method: 'POST', body: { password: document.getElementById('password').value } });
			await start();
		} catch (err) {
			document.getElementById('login-error').textContent = err.status === 404 ? 'There is no owner panel on this address.' : err.message;
		}
	});
}

const header = () => `
	<header class="header">
		<a href="#"><span class="brand-title">Tiny Gallery</span></a>
		<div class="row-actions">
			<button class="btn-small" id="logout">Log out</button>
		</div>
	</header>`;

function bindHeader() {
	document.getElementById('logout').onclick = () => run(async () => {
		await api('logout', { method: 'POST' });
		renderLogin();
	});
}

/* The list of clients */

const yearRows = years => years.map(y => `
	<tr><td>${esc(y.year)}</td><td>${euros(y.total)}</td><td>${euros(y.paid)}</td><td>${y.unpaid ? `<b>${euros(y.unpaid)}</b>` : euros(0)}</td></tr>`).join('');

const yearTable = (years, caption) => (years.length ? `
	<div class="billing-wrap">
		<table class="billing">
			<caption>${caption}</caption>
			<thead><tr><th>Year</th><th>Total</th><th>Paid</th><th>Unpaid</th></tr></thead>
			<tbody>${yearRows(years)}</tbody>
		</table>
	</div>` : '<p class="admin-hint">No bills yet: a month gets its bill when it is over.</p>');

function clientRow(c) {
	const facts = [];
	if (c.error) facts.push(`<strong class="storage-warning danger">${esc(c.error)}</strong>`);
	else if (c.connected) {
		facts.push(`Storage: ${storageText(c)} · ${plural(c.photos, 'photo')}`);
		facts.push(`${c.last_login ? `Last login ${timeAgo(c.last_login)}` : 'Never logged in'} · ${c.has_password ? 'password set' : 'no password yet'}`
			+ (c.invite_expires ? ` · invite open until ${dayName(c.invite_expires)}` : ''));
	}
	facts.push(`Price: ${priceText(c)}${c.unpaid ? ` · <b>unpaid ${euros(c.unpaid)}</b>` : c.bills.length ? ' · nothing unpaid' : ''}`);
	if (c.unpublished) facts.push(`<strong class="storage-warning danger">${esc(c.unpublished)}</strong>`);
	return `
		<li class="client-row">
			<div>
				<a class="folder-name" href="#client/${esc(c.id)}">${esc(c.name)}</a>
				<span class="folder-meta">${c.connected ? `<a href="https://${esc(c.host)}/" target="_blank" rel="noopener">${esc(c.host)}</a>` : 'not connected'}</span>
			</div>
			<div class="client-facts">${statusBadge(c)}${facts.map(f => `<span>${f}</span>`).join('')}</div>
			<div class="row-actions"><a class="btn-small" href="#client/${esc(c.id)}">Manage</a></div>
		</li>`;
}

function renderList() {
	document.title = 'Tiny Gallery';
	const logRows = S.log.map(l => `
		<tr><td>${moment(l.at)}</td><td>${esc(l.client_id || '')}</td><td>${esc(l.action)}</td><td>${esc(l.detail || '')}</td></tr>`).join('');
	app.innerHTML = `
		${header()}
		<main class="admin">
			${S.over ? `<p class="notice-line warning" role="alert">${esc(S.over)}</p>` : ''}
			<h2 class="admin-h">Clients</h2>
			<p class="admin-hint">New clients are added with the setup script, not here. This panel reads up to ${S.max_clients} clients.</p>
			<ul class="folder-list">${S.clients.map(clientRow).join('') || '<li class="client-row">No clients yet.</li>'}</ul>

			<h2 class="admin-h">Bills, all clients</h2>
			<p class="admin-hint">A calculation, not an invoice: the sums of the monthly storage fees worked out here, VAT included.</p>
			${yearTable(S.years, 'Per calendar year')}

			<h2 class="admin-h">Log</h2>
			<p class="admin-hint">The latest 50 things done in this panel.</p>
			<div class="billing-wrap">
				<table class="billing">
					<thead><tr><th>When</th><th>Client</th><th>What</th><th>Detail</th></tr></thead>
					<tbody>${logRows}</tbody>
				</table>
			</div>
			<p class="admin-hint">Lost a phone or laptop that was logged in?
				<button type="button" class="link-btn" id="logout-all">Log out on all devices</button></p>
		</main>`;
	bindHeader();
	document.getElementById('logout-all').onclick = () => run(async () => {
		if (!confirm('Log out of the owner panel on all devices, this one too?')) return;
		await api('logout-all', { method: 'POST' });
		renderLogin();
	});
}

/* One client */

// Shown once, after "New invite link": the link is not stored anywhere, only its fingerprint.
let shownInvite = null; // { id, link, expires }

function renderClient(id) {
	const c = S.clients.find(x => x.id === id);
	if (!c) {
		location.hash = '';
		return;
	}
	document.title = `${c.name} · Tiny Gallery`;
	const rateRows = c.rates.map(r => `
		<tr>
			<td>${monthName(r.from)}</td>
			<td>${perGb(r.per_gb)}</td>
			<td>${r.vat == null ? `${c.default_vat}% <small>default</small>` : `${r.vat}%`}</td>
			<td>${r.from > c.month ? `<button type="button" class="link-btn" data-remove-rate="${esc(r.from)}">Remove</button>` : r.from === c.month ? '<small>this month</small>' : ''}</td>
		</tr>`).join('');
	const billRows = [...c.bills].reverse().map(b => `
		<tr>
			<td>${monthName(b.month)}</td>
			<td>${(b.peak_bytes / 1e9).toFixed(2)} GB</td>
			<td>${b.gb} GB</td>
			<td>${perGb(b.per_gb)}</td>
			<td>${euros(b.net)}</td>
			<td>${euros(b.tax)} <small>${b.vat}%</small></td>
			<td><b>${euros(b.total)}</b></td>
			<td>${b.paid ? `Paid <small>${dayName(b.paid_at)}</small>` : '<b>Unpaid</b>'}</td>
			<td><button type="button" class="link-btn" data-bill="${esc(b.month)}" data-paid="${b.paid ? '' : '1'}">${b.paid ? 'Mark unpaid' : 'Mark paid'}</button></td>
		</tr>`).join('');
	const invite = shownInvite?.id === c.id ? shownInvite : null;

	app.innerHTML = `
		${header()}
		<main class="admin">
			<p><a class="btn-small" href="#">← Clients</a></p>
			<h2 class="admin-h">${esc(c.name)} ${statusBadge(c)}</h2>
			<p class="admin-hint">${c.connected ? `<a href="https://${esc(c.host)}/" target="_blank" rel="noopener">${esc(c.host)}</a> · ` : ''}id ${esc(c.id)}${
				c.connected && !c.error ? ` · ${storageText(c)} · ${plural(c.photos, 'photo')} · ${c.last_login ? `last login ${timeAgo(c.last_login)}` : 'never logged in'}` : ''}</p>
			${!c.connected ? '<p class="notice-line warning" role="status">Not connected: this client is no longer in CLIENTS. Its bills are kept; its site cannot be reached from here.</p>' : ''}
			${c.error ? `<p class="notice-line danger" role="alert">${esc(c.error)}</p>
				<p class="admin-hint">Changes are saved here and reach the site when its database answers again.</p>` : ''}
			${c.unpublished ? `<p class="notice-line danger" role="alert">${esc(c.unpublished)}</p>` : ''}

			${c.connected ? `
			<div class="row-actions panel-actions">
				<button type="button" class="btn-small" id="open-as">Open as client</button>
				<button type="button" class="btn-small" id="new-invite">New invite link</button>
				${c.invite_expires ? '<button type="button" class="btn-small danger" id="cancel-invite">Cancel open invite</button>' : ''}
			</div>
			<p class="admin-hint">${c.has_password ? 'This client has a password.' : 'This client has no password yet.'}
				${c.invite_expires ? `An invite link is open until ${dayName(c.invite_expires)}.` : 'No invite link is open.'}
				A new invite link replaces the open one; it also resets a forgotten password. Opening as client is written into the log.</p>
			${invite ? `
			<div class="inline-form" id="invite-shown">
				<input class="field link-field" id="invite-link" value="${esc(invite.link)}" readonly aria-label="Invite link">
				<button type="button" class="btn-small" id="copy-invite">Copy</button>
			</div>
			<p class="admin-hint">Send this link to the client. It is shown only now, works once and until ${dayName(invite.expires)}.</p>` : ''}` : ''}

			<h2 class="admin-h">Status and storage limit</h2>
			<form class="inline-form" id="settings">
				<select class="field" id="status" aria-label="Status">
					${Object.keys(STATUS).map(s => `<option value="${s}"${s === c.status ? ' selected' : ''}>${STATUS[s]}</option>`).join('')}
				</select>
				<input class="field" id="limit" type="number" min="0" step="any" inputmode="decimal" value="${c.limit_bytes ? c.limit_bytes / 1e9 : ''}"
					placeholder="Storage limit in GB (empty: none)" aria-label="Storage limit in GB, empty for none">
				<button class="btn-small" type="submit">Save</button>
			</form>
			<p class="admin-hint">Paused: visitors see "This gallery is closed for now"; the client can log in, look and delete, but not upload.
				Closed: the same, and the client cannot log in. Photo addresses that someone already has keep loading in both.
				Neither changes the bills: files that are still stored are still billed. To stop billing, set the price to 0 from a coming month.
				At the storage limit (1 GB = 1,000,000,000 bytes, trash included) uploads stop; the gallery stays online.</p>
			<form class="inline-form" id="note-form">
				<input class="field" id="note" value="${esc(c.note)}" maxlength="500" placeholder="Note (only you see it)" aria-label="Note">
				<button class="btn-small" type="submit">Save note</button>
			</form>

			<h2 class="admin-h">Prices</h2>
			<p class="admin-hint">Per GB and month, before VAT. A price starts in this month (${monthName(c.month)}, ${esc(c.timezone.replace('_', ' '))} time) or a later one;
				a second price for the same month replaces the first. Months that are over keep their price.</p>
			${c.rates.length ? `
			<div class="billing-wrap">
				<table class="billing">
					<thead><tr><th>From</th><th>Per GB</th><th>VAT</th><th></th></tr></thead>
					<tbody>${rateRows}</tbody>
				</table>
			</div>` : '<p class="admin-hint">No price yet: nothing is billed.</p>'}
			<form class="inline-form" id="rate-form">
				<input class="field" id="rate-from" type="month" min="${esc(c.month)}" value="${esc(c.month)}" aria-label="From month" required>
				<input class="field" id="rate-price" type="number" min="0" max="100" step="any" inputmode="decimal" placeholder="€ per GB" aria-label="Price per GB in euros" required>
				<input class="field" id="rate-vat" type="number" min="0" max="100" step="any" inputmode="decimal" placeholder="VAT % (empty: ${c.default_vat})" aria-label="VAT percent, empty for the default">
				<button class="btn-small" type="submit">Set price</button>
			</form>

			<h2 class="admin-h">Bills</h2>
			<p class="admin-hint">A calculation, not an invoice. A month gets its bill when it is over, from the highest stored size of the month,
				and the bill never changes after that. The client sees the same figures, and Paid or Unpaid, on the Billing page.</p>
			${c.bills.length ? `
			<div class="billing-wrap">
				<table class="billing" id="bills">
					<thead><tr><th>Month</th><th>Highest</th><th>Billed</th><th>Per GB</th><th>Net</th><th>VAT</th><th>Total</th><th>Status</th><th></th></tr></thead>
					<tbody>${billRows}</tbody>
				</table>
			</div>
			${yearTable(c.years, 'Per calendar year')}` : '<p class="admin-hint">No bills yet.</p>'}
		</main>`;
	bindHeader();
	bindClient(c);
}

function bindClient(c) {
	const change = async (path, options, done = 'Saved') => {
		const r = await api(`clients/${c.id}${path}`, options);
		await reload();
		// Saved in the owner's database, but the client's site does not have it (yet): say why.
		toast(r.published === false ? r.error : done, r.published === false);
	};
	const on = (id, event, fn) => document.getElementById(id)?.addEventListener(event, e => { e.preventDefault(); run(() => fn(e)); });

	on('settings', 'submit', async () => {
		const status = document.getElementById('status').value;
		const limit = document.getElementById('limit').value.trim();
		if (status !== c.status && status !== 'active') {
			const ask = status === 'paused'
				? `Pause ${c.name}?\n\nVisitors will see "This gallery is closed for now". The client can still log in, look and delete, but not upload. Billing goes on.`
				: `Close ${c.name}?\n\nVisitors will see "This gallery is closed for now", and the client cannot log in any more. Billing goes on.`;
			if (!confirm(ask)) return;
		}
		await change('', { method: 'PATCH', body: { status, limit_gb: limit === '' ? null : Number(limit) } });
	});
	on('note-form', 'submit', () => change('', { method: 'PATCH', body: { note: document.getElementById('note').value } }));
	on('rate-form', 'submit', async () => {
		const vat = document.getElementById('rate-vat').value.trim();
		await change('/rates', { method: 'PUT', body: {
			from: document.getElementById('rate-from').value,
			per_gb: Number(document.getElementById('rate-price').value),
			vat: vat === '' ? null : Number(vat),
		} }, 'Price set');
	});
	app.querySelector('main').addEventListener('click', e => {
		const rate = e.target.closest('[data-remove-rate]');
		const bill = e.target.closest('[data-bill]');
		if (rate) run(() => change(`/rates/${rate.dataset.removeRate}`, { method: 'DELETE' }, 'Price removed'));
		if (bill) run(() => change(`/bills/${bill.dataset.bill}`, { method: 'PUT', body: { paid: Boolean(bill.dataset.paid) } }, bill.dataset.paid ? 'Marked paid' : 'Marked unpaid'));
	});

	on('new-invite', 'click', async () => {
		if (c.invite_expires && !confirm('An invite link is open. A new one replaces it: the old link stops working.')) return;
		if (c.has_password && !c.invite_expires && !confirm(`${c.name} has a password. An invite link lets its holder choose a new one. Make the link?`)) return;
		const r = await api(`clients/${c.id}/invite`, { method: 'POST' });
		shownInvite = { id: c.id, link: r.link, expires: r.expires };
		await reload();
	});
	on('cancel-invite', 'click', async () => {
		if (!confirm('Cancel the open invite link? It stops working.')) return;
		await api(`clients/${c.id}/invite`, { method: 'DELETE' });
		shownInvite = null;
		await reload();
		toast('Invite cancelled');
	});
	on('copy-invite', 'click', async () => {
		const field = document.getElementById('invite-link');
		try {
			await navigator.clipboard.writeText(field.value);
			toast('Copied');
		} catch {
			field.select();
			toast('Select the link and copy it');
		}
	});
	// The new tab is opened at once, while the click still counts for the browser's pop-up blocker, and gets
	// its address when the one-time link is there (good for a minute).
	on('open-as', 'click', async () => {
		const tab = window.open('', '_blank');
		try {
			const r = await api(`clients/${c.id}/entry`, { method: 'POST' });
			if (!tab) return toast('The browser blocked the new tab. Allow pop-ups for this page and try again.', true);
			tab.opener = null;
			tab.location.replace(r.url);
		} catch (e) {
			tab?.close();
			throw e;
		}
	});
}

/* Routing */

async function reload() {
	S = await api('state');
	draw();
}

function draw() {
	const m = location.hash.match(/^#client\/([a-z0-9-]+)$/);
	if (m) renderClient(m[1]);
	else renderList();
}

let shownHash = null;
function route() {
	// A link shown once is gone when the page is left.
	if (location.hash !== shownHash) shownInvite = null;
	const top = location.hash !== shownHash;
	shownHash = location.hash;
	run(async () => {
		await reload();
		if (top) window.scrollTo(0, 0);
	});
}

async function start() {
	// Also reached as /owner, the page's own address: show the short one.
	if (location.pathname !== '/') history.replaceState(null, '', `/${location.hash}`);
	try {
		S = await api('state');
	} catch (e) {
		if (!(e instanceof LoginNeeded)) renderLogin(e.status === 404 ? 'There is no owner panel on this address.' : e.message);
		return;
	}
	shownHash = location.hash;
	window.onhashchange = route;
	draw();
}

start();
