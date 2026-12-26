// Admin panel: login, albums and uploads, private folders, cover photos.
const app = document.getElementById('app');
let S = null; // state from /api/admin/state

const ICON = {
	folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 6.5h6l2 2h10V19H3z"/></svg>',
	grip: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>',
};

ICON.heart = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/></svg>';

// One line under a folder name: albums, views, last opened, favourites, password and expiry at a glance.
function folderMeta(f, albums) {
	const today = new Date().toISOString().slice(0, 10);
	return [
		plural(albums.length, 'album'),
		plural(f.views, 'view'),
		// Stored in UTC as "YYYY-MM-DD HH:MM:SS".
		f.last_viewed_at ? `opened ${timeAgo(Date.parse(f.last_viewed_at.replace(' ', 'T') + 'Z'))}` : 'not opened yet',
		f.favorites && `♥ ${f.favorites}`,
		f.has_password && 'password',
		f.expires_at && (f.expires_at < today ? 'expired' : `until ${esc(dayText(f.expires_at))}`),
		f.downloads_off && 'downloads off',
	].filter(Boolean).join(' · ');
}

const gripHtml ='<span class="drag-handle" title="Drag to reorder">' + ICON.grip + '</span>';

// Drag to reorder the [data-id] children of a list or grid, by their .drag-handle; mouse and touch.
// onDrop gets the ids in their new order.
function makeSortable(container, onDrop) {
	let drag = null;
	container.addEventListener('pointerdown', e => {
		const handle = e.target.closest('.drag-handle');
		const item = handle?.closest('[data-id]');
		if (!item || item.parentElement !== container) return;
		e.preventDefault();
		try { container.setPointerCapture(e.pointerId); } catch {}
		drag = { item, x: e.clientX, y: e.clientY, moved: false };
	});
	container.addEventListener('pointermove', e => {
		if (!drag) return;
		if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
		drag.moved = true;
		drag.item.classList.add('dragging');
		const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]');
		if (!over || over === drag.item || over.parentElement !== container) return;
		const r = over.getBoundingClientRect();
		const style = getComputedStyle(container);
		const sideBySide = style.display === 'grid' || (style.display === 'flex' && style.flexDirection.startsWith('row'));
		const after = sideBySide ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
		container.insertBefore(drag.item, after ? over.nextSibling : over);
	});
	const end = () => {
		if (!drag) return;
		const moved = drag.moved;
		drag.item.classList.remove('dragging');
		drag = null;
		if (moved) onDrop([...container.children].filter(el => el.dataset.id).map(el => Number(el.dataset.id)));
	};
	container.addEventListener('pointerup', end);
	container.addEventListener('pointercancel', end);
}

/* JPEG metadata, read and edited in the browser before upload */

// Finds the EXIF block: date taken (DateTimeOriginal) and where the GPS block is. null if there is no EXIF.
function readExif(buf) {
	const v = new DataView(buf);
	if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return null;
	for (let o = 2; o + 10 < v.byteLength;) {
		const marker = v.getUint16(o);
		const len = v.getUint16(o + 2);
		if (marker === 0xffda) break; // image data starts, no more metadata
		if (marker === 0xffe1 && v.getUint32(o + 4) === 0x45786966) { // "Exif"
			const t = o + 10; // TIFF header
			const le = v.getUint16(t) === 0x4949;
			const u16 = p => v.getUint16(t + p, le);
			const u32 = p => v.getUint32(t + p, le);
			// tag -> offset of its 12-byte entry, relative to the TIFF header
			const ifd = p => {
				const entries = {};
				for (let i = 0, n = u16(p); i < n; i++) entries[u16(p + 2 + i * 12)] = p + 2 + i * 12;
				return entries;
			};
			const ifd0 = ifd(u32(4));
			let taken = null;
			if (ifd0[0x8769] !== undefined) {
				const sub = ifd(u32(ifd0[0x8769] + 8));
				const e = sub[0x9003] ?? sub[0x9004];
				if (e !== undefined) {
					const off = u32(e + 8);
					const s = String.fromCharCode(...new Uint8Array(buf, t + off, 19));
					if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) taken = s.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
				}
			}
			return { v, t, le, u16, u32, gps: ifd0[0x8825] ?? null, taken };
		}
		o += 2 + len;
	}
	return null;
}

// Blanks the location in place: every GPS entry and its data in the EXIF block, and GPS fields in XMP
// (Lightroom and phones often write both). Sizes stay the same, so the rest of the file is untouched.
function stripGps(buf) {
	const x = readExif(buf);
	if (x && x.gps !== null) {
		const { v, t, le, u16, u32 } = x;
		const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 11: 4, 12: 8 };
		const gps = u32(x.gps + 8);
		for (let i = 0, n = u16(gps); i < n; i++) {
			const e = gps + 2 + i * 12;
			const bytes = (SIZE[u16(e + 2)] || 1) * u32(e + 4);
			if (bytes > 4) new Uint8Array(buf, t + u32(e + 8), bytes).fill(0);
			new Uint8Array(buf, t + e, 12).fill(0);
		}
		v.setUint16(t + gps, 0, le);
	}
	const v = new DataView(buf);
	for (let o = 2; o + 4 < v.byteLength;) {
		const marker = v.getUint16(o);
		const len = v.getUint16(o + 2);
		if (marker === 0xffda) break;
		if (marker === 0xffe1) {
			const seg = new Uint8Array(buf, o + 4, len - 2);
			const text = new TextDecoder('latin1').decode(seg);
			if (text.startsWith('http://ns.adobe.com/xap/1.0/')) {
				const blanked = text
					.replace(/exif:GPS\w+="[^"]*"/g, m => ' '.repeat(m.length))
					.replace(/<exif:GPS(\w+)>[\s\S]*?<\/exif:GPS\1>/g, m => ' '.repeat(m.length));
				for (let i = 0; i < seg.length; i++) seg[i] = blanked.charCodeAt(i);
			}
		}
		o += 2 + len;
	}
}

// Search boxes for the album and folder lists; their text is kept while the admin page is open.
const queries = { albums: '', folders: '' };

// Lowercase without accents, so "seinajoki" finds "Seinäjoki".
const searchText = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Shows the list rows whose data-search contains every typed word.
function bindSearch(name) {
	const box = document.getElementById(`${name}-search`);
	if (!box) return;
	const filter = () => {
		const words = searchText(queries[name]).split(/\s+/).filter(Boolean);
		let shown = 0;
		app.querySelectorAll(`#${name}-list [data-search]`).forEach(li => {
			const match = words.every(w => li.dataset.search.includes(w));
			li.hidden = !match;
			if (match) shown++;
		});
		document.getElementById(`${name}-empty`).hidden = shown > 0;
		// No dragging then (style.css): the row would land between rows that are hidden.
		document.getElementById(`${name}-list`).classList.toggle('searching', words.length > 0);
	};
	box.addEventListener('input', () => {
		queries[name] = box.value;
		filter();
	});
	filter();
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Same as on the public pages: the bucket's own domain when IMG_URL is set, originals always through /img.
const img = (key, size) => (S?.img && size !== 'o' ? `${S.img}/${key}/${size}` : `/img/${key}/${size}`);

class LoginNeeded extends Error {}

async function api(path, { method = 'GET', body } = {}) {
	const headers = { 'x-admin': '1' };
	let payload;
	if (body !== undefined) {
		headers['content-type'] = 'application/json';
		payload = JSON.stringify(body);
	}
	const res = await fetch(`/api/admin/${path}`, { method, headers, body: payload });
	const data = await res.json().catch(() => ({}));
	if (res.status === 401 && path !== 'login') {
		renderLogin();
		throw new LoginNeeded();
	}
	if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
	return data;
}

// Runs an action and reports errors, so every button handler stays short.
async function run(fn) {
	try { await fn(); } catch (e) { if (!(e instanceof LoginNeeded)) toast(e.message, { long: true }); }
}

/* Login */

function renderLogin() {
	document.title = 'Admin';
	app.innerHTML = `
		<main class="notice">
			<form class="login" id="login">
				<h1>Admin</h1>
				<label class="form-field"><span>Password</span>
					<input class="field" type="password" id="password" autocomplete="current-password" aria-describedby="login-error" required autofocus></label>
				<button class="btn-outline" type="submit">Log in</button>
				<p class="login-error" id="login-error" role="alert"></p>
			</form>
		</main>`;
	document.getElementById('login').addEventListener('submit', async e => {
		e.preventDefault();
		try {
			await api('login', { method: 'POST', body: { password: document.getElementById('password').value } });
			await start();
		} catch (err) {
			document.getElementById('login-error').textContent = err.message;
		}
	});
}

/* Invite link, on a site with several clients: /admin#invite=<token> lets its holder choose the admin password.
   The same kind of link resets a forgotten one. */

function takeInvite() {
	const m = location.hash.match(/^#invite=([A-Za-z0-9]{32})$/);
	if (!m) return null;
	// Out of the address bar and the tab's history at once: until it is used, the link is as good as the password.
	history.replaceState(null, '', location.pathname + location.search);
	return m[1];
}

// From the owner panel, "Open as client": /admin#owner=<token> is good once, for a minute, and gives a session
// marked as the site owner's.
function takeEntry() {
	const m = location.hash.match(/^#owner=([A-Za-z0-9]{32})$/);
	if (!m) return null;
	history.replaceState(null, '', location.pathname + location.search);
	return m[1];
}

async function enterAsOwner(token) {
	try {
		await api('owner-entry', { method: 'POST', body: { token } });
	} catch (e) {
		renderLogin();
		document.getElementById('login-error').textContent = 'This link has been used or is over a minute old. Open the gallery again from the owner panel.';
		return;
	}
	await start();
}

// Both fields must match before anything is sent. Answers the password, or null after showing why not.
function chosenPassword(first, second, errorEl) {
	const problem = first.value.length < 12 ? 'Use at least 12 characters'
		: first.value !== second.value ? 'The two passwords are not the same' : '';
	errorEl.textContent = problem;
	if (problem) (first.value.length < 12 ? first : second).focus();
	return problem ? null : first.value;
}

function renderInvite(token) {
	document.title = 'Admin';
	app.innerHTML = `
		<main class="notice">
			<form class="login" id="invite">
				<h1>Choose a password</h1>
				<p>For the admin of this gallery. At least 12 characters; a few words in a row are easy to remember.</p>
				<label class="form-field"><span>New password</span>
					<input class="field" type="password" id="invite-password" minlength="12" maxlength="200" autocomplete="new-password" required autofocus></label>
				<label class="form-field"><span>Repeat password</span>
					<input class="field" type="password" id="invite-repeat" maxlength="200" autocomplete="new-password" required></label>
				<label class="check"><input type="checkbox" id="invite-show"> Show</label>
				<button class="btn-outline" type="submit">Save and log in</button>
				<p class="login-error" id="invite-error" role="alert"></p>
			</form>
		</main>`;
	const first = document.getElementById('invite-password');
	const second = document.getElementById('invite-repeat');
	const error = document.getElementById('invite-error');
	document.getElementById('invite-show').onchange = e => { first.type = second.type = e.target.checked ? 'text' : 'password'; };
	document.getElementById('invite').addEventListener('submit', async e => {
		e.preventDefault();
		const password = chosenPassword(first, second, error);
		if (!password) return;
		try {
			await api('invite', { method: 'POST', body: { token, password } });
			await start();
		} catch (err) {
			error.textContent = err.message;
		}
	});
}

/* Helpers for where an album lives */

const folderOf = id => S.folders.find(f => f.id === id);

function whereLabel(a) {
	if (a.folder_id) return `Folder: ${folderOf(a.folder_id)?.title || '?'}`;
	return a.hidden ? 'Hidden' : 'Home page';
}

function whereValue(a) {
	if (a.folder_id) return `folder:${a.folder_id}`;
	return a.hidden ? 'hidden' : 'home';
}

function whereSelect(id, selected) {
	return `
		<select class="field" id="${id}">
			<option value="home"${selected === 'home' ? ' selected' : ''}>Home page (public)</option>
			<option value="hidden"${selected === 'hidden' ? ' selected' : ''}>Hidden</option>
			${S.folders.map(f => `<option value="folder:${f.id}"${selected === `folder:${f.id}` ? ' selected' : ''}>Folder: ${esc(f.title)}</option>`).join('')}
		</select>`;
}

function parseWhere(v) {
	if (v.startsWith('folder:')) return { folder_id: Number(v.slice(7)), hidden: false };
	return { folder_id: null, hidden: v === 'hidden' };
}

function albumUrl(a) {
	const f = a.folder_id && folderOf(a.folder_id);
	return f ? `/f/${f.token}/${a.slug}` : `/a/${a.slug}`;
}

const header = () => `
	<header class="header">
		<div class="header-name"><a href="#"><span class="brand-title">Admin</span></a>${S.asOwner ? '<span class="header-status">Site owner</span>' : ''}</div>
		<div class="row-actions">
			<a class="btn-small" href="/" target="_blank" rel="noopener">View site</a>
			<button class="btn-small" id="logout">Log out</button>
		</div>
	</header>
	<div id="notices">${notices()}</div>`;

// What stays true for a while: a gallery that is paused or closed (from the owner panel), and full storage. On
// every page, because uploads happen on the album pages, which have no storage line.
const storageFull = () => Boolean(S.limit && S.storage && S.storage.bytes >= S.limit);
function notices() {
	const lines = [];
	if (S.status === 'paused') lines.push(['warning', 'This gallery is paused by the site owner: visitors see "This gallery is closed for now", and nothing can be uploaded.']);
	if (S.status === 'closed') lines.push(['warning', 'This gallery is closed: visitors see "This gallery is closed for now", and the client cannot log in.']);
	if (storageFull()) lines.push(['danger', 'Storage is full: to upload more, delete photos and empty the trash, or ask the site owner for more space.']);
	return lines.map(([level, l]) => `<p class="notice-line ${level}" role="status">${l}</p>`).join('');
}

function bindHeader() {
	document.getElementById('logout').onclick = () => run(async () => {
		await api('logout', { method: 'POST' });
		renderLogin();
	});
}

/* Storage used in R2: counted once a day, after trash was removed for good, and on Recount */

let counting = null; // the recount that is running, if any
let recountFailed = false;

// The photo count comes from the database and is always current; only the size needs a recount.
function storageLine(storage) {
	const button = '<button type="button" class="link-btn" id="recount">Recount</button>';
	const size = storage ? `${formatBytes(storage.bytes)} · ` : '';
	const age = counting ? 'counting…' : storage ? timeAgo(storage.checked) : 'not counted yet';
	const failed = recountFailed && !counting ? ' · the last count did not work' : '';
	const label = S.billing ? '<a href="#billing">Storage used</a> ·' : 'Storage used:';
	if (S.limit && storage) return limitedStorage(storage, `${label} `, `${plural(S.photoCount, 'photo')} · ${age}${failed}${counting ? '' : ` · ${button}`}`);
	return `${label} ${size}${plural(S.photoCount, 'photo')} · ${age}${failed}${counting ? '' : ` · ${button}`}`;
}

// With a storage limit (set in the owner panel): "3.7 of 10 GB", a bar, and from 80% a warning in words.
const limitText = bytes => (bytes >= 1e9 ? `${Number((bytes / 1e9).toFixed(2))} GB` : formatBytes(bytes));
function limitedStorage(storage, label, rest) {
	const share = storage.bytes / S.limit;
	const percent = Math.min(100, Math.floor(share * 100));
	const used = `${storage.bytes >= 1e9 ? (storage.bytes / 1e9).toFixed(1) : formatBytes(storage.bytes)} of ${limitText(S.limit)}`;
	// Full storage has a notice at the top of every page.
	const warning = share >= 1 ? ''
		: share >= 0.95 ? `Storage is almost full (${percent}%). Photos in the trash count too: emptying it frees space.`
		: share >= 0.8 ? `Storage is ${percent}% full. Photos in the trash count too.` : '';
	return `${label}${used} · ${rest}
		<span class="storage-bar" role="progressbar" aria-label="Storage used" aria-valuemin="0" aria-valuemax="100"
			aria-valuenow="${percent}" aria-valuetext="${used}, ${percent}%"><span style="width: ${percent}%"></span></span>
		${warning ? `<strong class="storage-warning">${warning}</strong>` : ''}`;
}

// The storage line is on the main page and the billing page; the notices are on every page.
function drawStorage() {
	const line = document.getElementById('storage');
	if (line) line.innerHTML = storageLine(S.storage);
	const top = document.getElementById('notices');
	// Only when it changed, or a screen reader would say it again after each count.
	if (top && top.innerHTML !== notices()) top.innerHTML = notices();
}

// Counts the bucket on the server. Never fails: answers what the server said, or null when it did not work
// (the storage line then says so, and Recount tries again). One count at a time: a second call gets the one
// that is running. body: { ifStale: true } lets the server skip the count when its number is still good;
// { clean: true } also removes leftover files (only sent after the admin confirmed, see recountClicked).
function recount(body = {}) {
	if (!counting) {
		counting = api('storage', { method: 'POST', body })
			.then(r => {
				S.storage = { bytes: r.bytes, checked: r.checked };
				S.storageStale = false;
				recountFailed = false;
				return r;
			})
			.catch(e => {
				if (!(e instanceof LoginNeeded)) recountFailed = true;
				return null;
			})
			.finally(() => {
				counting = null;
				drawStorage();
			});
		drawStorage();
	}
	return counting;
}

// The admin page recounts when the number is not good any more: once a day, so each day has its size for the
// billing, and after trash was removed for good. On every page of the admin, not only the main one.
const recountIfStale = () => (S.storageStale ? recount() : Promise.resolve(null));

// Recount: counts, then asks before removing files left by uploads that never finished. The automatic recount
// never removes anything. The server finds the files again itself when it removes them.
async function recountClicked() {
	await counting;
	const r = await recount();
	if (!r) return toast('Could not count the storage. Try again in a moment.');
	if (r.leftover?.files) {
		const found = `${plural(r.leftover.files, 'file')} (${formatBytes(r.leftover.bytes)})`;
		if (await ask({
			title: `Remove ${found} for good?`,
			text: 'They are left over from uploads that never finished. They are over a day old and belong to no photo in an album or in the trash.',
			action: 'Remove',
			danger: true,
		})) {
			const cleaned = await recount({ clean: true });
			toast(cleaned ? `Removed ${plural(cleaned.removed, 'leftover file')}` : 'Could not remove them. Try again in a moment.');
		}
	}
	// The billing page shows figures that came with the old count.
	if (location.hash === '#billing') route();
}
document.addEventListener('click', e => {
	if (e.target.closest('#recount')) run(recountClicked);
});

/* Billing: the monthly storage fee, when BILLING is set in wrangler.toml */

const euros = cents => `€${(cents / 100).toFixed(2)}`;
const monthName = m => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDay = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
// Two decimals, or as many as the price has (up to four): €0.15, €0.07, €0.155.
const perGb = r => {
	const rounded = Math.round(Number(r) * 10000) / 10000;
	return `€${rounded.toFixed(Math.max(2, (String(rounded).split('.')[1] || '').length))}`;
};

// One line to paste into an invoice.
function invoiceLine(m, vat) {
	return `Photo storage ${monthName(m.month)}: highest ${formatBytes(m.peak.bytes, 2)}, billed ${m.gb} GB × ${perGb(m.per_gb)} = `
		+ `${euros(m.net)} + VAT ${vat}% ${euros(m.tax)} = ${euros(m.total)}`;
}

async function renderBilling() {
	// Today not counted yet: show the page now, and again once the recount (a few seconds on big buckets) is in.
	// If the recount does not work, the page stays as it is and the storage line says so.
	if (S.storageStale) recountIfStale().then(r => { if (r && location.hash === '#billing') renderBilling(); });
	const b = await api('billing');
	document.title = 'Billing · Admin';
	// Paid or unpaid is marked in the owner panel, for the months that are over.
	const marked = b.months.some(m => m.paid !== undefined);
	const rows = b.months.map(m => `
		<tr>
			<td>${monthName(m.month)}${m.current ? ' <small>(so far)</small>' : ''}</td>
			<td>${m.peak ? `${formatBytes(m.peak.bytes, 2)} <small>${m.peak.carried ? 'from start' : shortDay(m.peak.day)}</small>` : '<small>no data</small>'}</td>
			<td>${m.peak ? `${m.gb} GB` : ''}</td>
			<td>${perGb(m.per_gb)}</td>
			<td>${m.peak ? euros(m.net) : ''}</td>
			<td>${m.peak ? euros(m.tax) : ''}</td>
			<td><b>${m.peak ? euros(m.total) : ''}</b></td>
			${marked ? `<td>${m.paid === undefined ? '' : m.paid ? 'Paid' : '<b>Unpaid</b>'}</td>` : ''}
			<td>${m.peak ? `<button type="button" class="link-btn" data-line="${esc(invoiceLine(m, m.vat ?? b.vat))}">Copy</button>` : ''}</td>
		</tr>`).join('');
	// Prices set in the owner panel may each have their own VAT.
	const vats = [...new Set(b.months.map(m => m.vat ?? b.vat))];
	app.innerHTML = `
		${header()}
		<main class="admin">
			<p><a class="btn-small" href="#">← Admin</a></p>
			<h2 class="admin-h">Billing</h2>
			<p class="admin-hint">Monthly storage fee: the month's highest stored size, rounded up to a whole GB
				(1 GB = 1,000,000,000 bytes), times the price per GB, plus VAT${vats.length === 1 ? ` ${vats[0]}%` : ' (each month\'s rate is in its Copy line)'}. Amounts are rounded up to the cent.
				Sizes are recorded at each upload and once a day; days are in ${esc(b.timezone.replace('_', ' '))} time.</p>
			<p class="admin-hint" id="storage">${storageLine(S.storage)}</p>
			<div class="billing-wrap">
				<table class="billing">
					<thead><tr><th>Month</th><th>Highest</th><th>Billed</th><th>Per GB</th><th>Net</th><th>VAT</th><th>Total</th>${marked ? '<th>Status</th>' : ''}<th></th></tr></thead>
					<tbody>${rows}</tbody>
				</table>
			</div>
		</main>`;
	app.querySelector('.billing').addEventListener('click', e => {
		const btn = e.target.closest('[data-line]');
		if (!btn) return;
		navigator.clipboard.writeText(btn.dataset.line).then(() => toast('Copied'), () => toast(btn.dataset.line));
	});
}

/* Cover chooser for the home page or a folder */

// The home page takes up to this many covers and shows one at random on each visit.
const HOME_COVERS = 5;

const thumbHtml = (p, selected) => `
	<button type="button" class="cover-thumb${selected ? ' selected' : ''}" data-photo="${p.id}" data-key="${p.key}">
		<img src="${img(p.key, 't')}" alt="" loading="lazy">
	</button>`;

// Cover chooser for the home page (several covers) or a folder (one), over many albums. Nothing loads until
// it is opened; then one album's photos at a time, picked from a list, so any photo can be the cover.
function coverChooser(kind, id, selectedIds, shownKey, albums) {
	albums = albums.filter(a => a.count);
	if (!albums.length) return '<p class="admin-hint cover-picker">Add photos to choose a cover.</p>';
	const multi = kind === 'home';
	return `
		<details class="cover-picker" data-kind="${kind}" data-id="${id}" data-selected="${selectedIds.filter(Boolean).join(',')}">
			<summary><img src="${img(shownKey || albums.find(a => a.cover)?.cover, 't')}" alt="">
				<span>${multi ? 'Cover photos' : 'Cover photo'}</span>
				${multi ? `<em class="cover-count">${selectedIds.length} of ${HOME_COVERS}, one at random on each visit</em>` : ''}
				<small>Change</small></summary>
			${multi ? '<div class="cover-thumbs cover-chosen"></div>' : ''}
			<select class="field cover-album" aria-label="Album to choose from">
				${albums.map(a => `<option value="${a.id}">${esc(a.title)} (${plural(a.count, 'photo')})</option>`).join('')}
			</select>
			<div class="cover-thumbs cover-photos"><p class="admin-hint">Loading…</p></div>
		</details>`;
}

// Cover chooser for one album: its photos are already on the page.
function coverPicker(kind, id, selectedIds, picks) {
	if (!picks.length) return '<p class="admin-hint cover-picker">Add photos to choose a cover.</p>';
	const multi = kind === 'home';
	const selected = new Set(selectedIds.filter(Boolean));
	if (!multi && !selected.size) selected.add(picks[0].id);
	const shown = picks.find(p => selected.has(p.id)) || picks[0];
	return `
		<details class="cover-picker" data-kind="${kind}" data-id="${id}">
			<summary><img src="${img(shown.key, 't')}" alt="">
				<span>${multi ? 'Cover photos' : 'Cover photo'}</span>
				${multi ? `<em class="cover-count">${selected.size} of ${HOME_COVERS}, one at random on each visit</em>` : ''}
				<small>Change</small></summary>
			<div class="cover-thumbs">
				${picks.map(p => thumbHtml(p, selected.has(p.id))).join('')}
			</div>
		</details>`;
}

// onAlbumCover: lets the album editor update its photo grid when the cover changes.
function bindCoverPickers(onAlbumCover) {
	app.querySelectorAll('.cover-picker').forEach(picker => {
		const select = picker.querySelector('.cover-album');
		const selected = () => new Set((picker.dataset.selected || '').split(',').filter(Boolean).map(Number));
		// Home: the chosen covers in their own row, so ones from other albums can be removed too.
		const drawChosen = () => {
			const row = picker.querySelector('.cover-chosen');
			if (row) row.innerHTML = S.homeCovers.map(p => thumbHtml(p, true)).join('');
		};
		const loadAlbum = () => run(async () => {
			const box = picker.querySelector('.cover-photos');
			box.innerHTML = '<p class="admin-hint">Loading…</p>';
			const { photos } = await api(`albums/${select.value}`);
			const ids = selected();
			box.innerHTML = photos.map(p => thumbHtml(p, ids.has(p.id))).join('');
		});
		if (select) {
			picker.addEventListener('toggle', () => {
				if (!picker.open || picker.dataset.loaded) return;
				picker.dataset.loaded = '1';
				drawChosen();
				loadAlbum();
			});
			select.onchange = loadAlbum;
		}
		picker.addEventListener('click', e => {
			const thumb = e.target.closest('.cover-thumb');
			if (!thumb) return;
			run(async () => {
				const photoId = Number(thumb.dataset.photo);
				const kind = picker.dataset.kind;
				const mark = ids => {
					picker.dataset.selected = [...ids].join(',');
					picker.querySelectorAll('.cover-photos .cover-thumb').forEach(b => b.classList.toggle('selected', ids.has(Number(b.dataset.photo))));
				};
				if (kind === 'home') {
					// Toggle in or out of the set; the summary shows the first chosen one.
					const ids = new Set(S.homeCovers.map(c => c.id));
					if (ids.has(photoId)) ids.delete(photoId);
					else if (ids.size >= HOME_COVERS) return toast(`Up to ${HOME_COVERS} cover photos. Remove one first.`);
					else ids.add(photoId);
					await api('home-covers', { method: 'PUT', body: { ids: [...ids] } });
					S.homeCovers = [...ids].map(pid => S.homeCovers.find(c => c.id === pid) || { id: pid, key: thumb.dataset.key });
					mark(ids);
					drawChosen();
					picker.querySelector('.cover-count').textContent = `${ids.size} of ${HOME_COVERS}, one at random on each visit`;
					if (S.homeCovers[0]) picker.querySelector('summary img').src = img(S.homeCovers[0].key, 't');
					return toast(ids.size ? 'Home covers saved' : 'No cover chosen: the first album\'s cover is used');
				}
				if (kind === 'folder') {
					await api(`folders/${picker.dataset.id}`, { method: 'PATCH', body: { cover_photo_id: photoId } });
					Object.assign(folderOf(Number(picker.dataset.id)), { cover_photo_id: photoId, cover_key: thumb.dataset.key });
					mark(new Set([photoId]));
					picker.querySelector('summary img').src = img(thumb.dataset.key, 't');
					return toast('Cover saved');
				} else {
					await api(`albums/${picker.dataset.id}`, { method: 'PATCH', body: { cover_photo_id: photoId } });
					onAlbumCover?.(photoId);
				}
				picker.querySelectorAll('.cover-thumb').forEach(b => b.classList.toggle('selected', b === thumb));
				picker.querySelector('summary img').src = img(thumb.dataset.key, 't');
				toast('Cover saved');
			});
		});
	});
}

// Quick look at a photo (display size) from the album editor; arrow keys move, Esc or a click closes.
function previewPhotos(photos, start) {
	let i = start;
	const el = document.createElement('div');
	el.className = 'modal preview';
	const show = () => {
		const p = photos[i];
		el.innerHTML = `
			<figure>
				<img src="${img(p.key, 'd')}" alt="">
				<figcaption>${esc(p.name)} · ${i + 1} / ${photos.length}</figcaption>
			</figure>
			<button type="button" class="preview-nav prev" data-step="-1" title="Previous">‹</button>
			<button type="button" class="preview-nav next" data-step="1" title="Next">›</button>`;
	};
	const close = () => { el.remove(); document.removeEventListener('keydown', onKey); };
	const step = d => { i = (i + d + photos.length) % photos.length; show(); };
	const onKey = e => {
		if (e.key === 'Escape') close();
		if (e.key === 'ArrowLeft') step(-1);
		if (e.key === 'ArrowRight') step(1);
	};
	el.addEventListener('click', e => {
		const nav = e.target.closest('[data-step]');
		if (nav) step(Number(nav.dataset.step));
		else close();
	});
	document.addEventListener('keydown', onKey);
	show();
	document.body.appendChild(el);
}

/* QR codes for links: the library loads only when one is asked for */

function loadScript(src) {
	return new Promise((resolve, reject) => {
		const s = Object.assign(document.createElement('script'), { src });
		s.onload = resolve;
		s.onerror = () => reject(new Error('Could not load the QR code maker'));
		document.head.appendChild(s);
	});
}

async function makeQr(url) {
	if (!window.qrcode) await loadScript('/vendor/qrcode.js');
	const qr = qrcode(0, 'M');
	qr.addData(url);
	qr.make();
	return qr;
}

// A big QR code for printing or showing on a screen, with a PNG to save.
async function showQr(url, title) {
	const qr = await makeQr(url);
	const n = qr.getModuleCount();
	const cell = Math.ceil(1200 / n);
	const canvas = Object.assign(document.createElement('canvas'), { width: (n + 8) * cell, height: (n + 8) * cell });
	const g = canvas.getContext('2d');
	g.fillStyle = '#fff';
	g.fillRect(0, 0, canvas.width, canvas.height);
	g.fillStyle = '#000';
	for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + 4) * cell, (r + 4) * cell, cell, cell);
	const el = document.createElement('div');
	el.className = 'modal';
	el.innerHTML = `
		<div class="modal-box qr-box">
			<h2>${esc(title)}</h2>
			<div class="qr-code">${qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true })}</div>
			<p class="qr-url">${esc(url)}</p>
			<div class="row-actions">
				<a class="btn-small" download="${esc(slugText(title))}-qr.png" href="${canvas.toDataURL('image/png')}">Save PNG</a>
				<button type="button" class="btn-small primary" data-close>Close</button>
			</div>
		</div>`;
	const close = () => { el.remove(); document.removeEventListener('keydown', onKey); };
	const onKey = e => { if (e.key === 'Escape') close(); };
	el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) close(); });
	document.addEventListener('keydown', onKey);
	document.body.appendChild(el);
}

const slugText = s => searchText(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'gallery';

/* Trash: deleted photos and albums, restorable for S.trashDays days */

function trashHtml() {
	if (!S.trash.length) return '';
	const left = t => {
		const days = Math.ceil((t.deleted_at + S.trashDays * 86400000 - Date.now()) / 86400000);
		return days <= 1 ? 'removed within a day' : `${days} days left`;
	};
	const albums = S.trash.filter(t => t.kind === 'album');
	const photos = S.trash.filter(t => t.kind === 'photo');
	return `
		<h2 class="admin-h">Trash</h2>
		<p class="admin-hint">Deleted photos and albums stay here for ${S.trashDays} days, then they are removed for good.
			<button type="button" class="link-btn" data-trash-empty>Empty trash now</button></p>
		<ul class="folder-list" id="trash-list">
			${albums.map(t => `
				<li class="album-row trash-row" data-trash="${t.id}">
					<span class="album-thumb">${t.key ? `<img src="${img(t.key, 't')}" alt="">` : ''}</span>
					<div class="folder-info">
						<span class="folder-name">${esc(t.title)}</span>
						<span class="folder-meta">Album · ${plural(t.photos, 'photo')} · ${left(t)}</span>
					</div>
					<div class="row-actions">
						<button class="btn-small" data-restore>Restore</button>
						<button class="btn-small danger" data-purge>Delete now</button>
					</div>
				</li>`).join('')}
		</ul>
		${photos.length ? `
			<div class="trash-photos">
				${photos.map(t => `
					<figure data-trash="${t.id}" title="${esc(t.title)} · ${left(t)}">
						<img src="${img(t.key, 't')}" alt="" loading="lazy">
						<button class="btn-small" data-restore>Restore</button>
					</figure>`).join('')}
			</div>` : ''}`;
}

function bindTrash() {
	app.querySelectorAll('[data-trash] [data-restore]').forEach(btn => {
		btn.onclick = () => run(async () => {
			await api(`trash/${btn.closest('[data-trash]').dataset.trash}/restore`, { method: 'POST' });
			toast('Restored');
			await refresh();
		});
	});
	app.querySelectorAll('[data-trash] [data-purge]').forEach(btn => {
		btn.onclick = () => run(async () => {
			const item = S.trash.find(t => t.id === Number(btn.closest('[data-trash]').dataset.trash));
			if (!(await ask({
				title: `Delete "${item.title}" for good?`,
				text: `Its ${plural(item.photos, 'photo')} cannot be brought back.`,
				action: 'Delete',
				danger: true,
			}))) return;
			clearToast(); // an "Undo" on it would offer what is gone
			await api(`trash/${item.id}`, { method: 'DELETE' });
			toast('Deleted for good');
			await refresh();
		});
	});
	const empty = app.querySelector('[data-trash-empty]');
	if (empty) empty.onclick = () => run(async () => {
		const total = S.trash.length;
		if (!(await ask({
			title: `Delete ${plural(total, 'item')} for good?`,
			text: 'Everything in the trash is removed, photos and albums. They cannot be brought back.',
			action: 'Delete',
			danger: true,
		}))) return;
		clearToast();
		// A big trash is emptied in parts, one request each.
		empty.disabled = true;
		const job = startJob('Deleting', total);
		let left = total;
		try {
			for (let r = { left: 1, removed: 1 }; r.left && r.removed && !job.stopped;) {
				r = await api('trash', { method: 'DELETE' });
				left = r.left;
				job.update(Math.max(0, total - left));
			}
			toast(left ? `Stopped: ${plural(left, 'item')} still in the trash` : 'The trash is empty');
		} finally {
			job.end();
			await refresh();
		}
	});
}

/* Undo: the message after a delete, a move or a sort takes it back */

// The album page that is open, so "Undo" can bring its photos back without drawing the page anew (a form being
// filled in and a running upload stay).
let openAlbum = null; // { id, grid, reload }

// Only one delete or move of photos at a time, also when the admin goes to another page meanwhile.
let working = false;

// Shows what changed on the server, wherever the admin is by now. Any open album is read again: photos may have
// come back to it, or left it.
async function showChanged() {
	if (openAlbum?.grid.isConnected) {
		S = await api('state');
		await openAlbum.reload();
	} else await refresh();
}

const undoDelete = trash => run(async () => {
	let restored = 0;
	try {
		for (let i = 0; i < trash.length; i += PHOTOS_PER_REQUEST) {
			restored += (await api('trash/restore', { method: 'POST', body: { ids: trash.slice(i, i + PHOTOS_PER_REQUEST) } })).restored;
		}
	} finally {
		// Also after an error partway: the parts before it are back.
		await showChanged();
	}
	toast(restored === trash.length ? `${plural(restored, 'photo')} restored`
		: restored ? `${count(restored)} of ${plural(trash.length, 'photo')} restored` : 'Could not be restored: the photos or their album are gone');
});

// moves: what each part of the move answered; the last part goes back first.
const undoMove = moves => run(async () => {
	try {
		for (const m of [...moves].reverse()) await api('photos/unmove', { method: 'POST', body: m.undo });
	} finally {
		await showChanged();
	}
	toast('Moved back');
});

// Copy link and QR code buttons next to a link field.
function bindLinks() {
	app.querySelectorAll('[data-copy]').forEach(btn => {
		btn.onclick = async () => {
			const field = btn.closest('.folder-row').querySelector('.link-field');
			try { await navigator.clipboard.writeText(field.value); } catch { field.select(); document.execCommand('copy'); }
			btn.textContent = 'Copied';
			setTimeout(() => { btn.textContent = 'Copy link'; }, 1500);
		};
	});

	app.querySelectorAll('[data-qr]').forEach(btn => {
		btn.onclick = () => run(() => showQr(btn.closest('.folder-row').querySelector('.link-field').value, btn.dataset.qr));
	});
}

/* Main page */

function renderMain() {
	document.title = 'Admin';
	const publicAlbums = S.albums.filter(a => !a.folder_id && !a.hidden);
	const today = new Date().toISOString().slice(0, 10);

	app.innerHTML = `
		${header()}
		<main class="admin">
			<h2 class="admin-h">Site name</h2>
			<p class="admin-hint">Shown on every cover, in the footer, the browser tab and link previews.</p>
			<form class="inline-form" id="site-name">
				<label class="form-field"><span>Name</span>
					<input class="field" id="site-name-value" value="${esc(S.photographer)}" maxlength="60" required></label>
				<button class="btn-small" type="submit">Save</button>
			</form>
			<p class="admin-hint" id="storage">${storageLine(S.storage)}</p>
			<label class="check"><input type="checkbox" id="strip-gps"${S.stripGps ? ' checked' : ''}>
				Remove GPS location from originals when uploading (JPEG)</label>
			<form class="inline-form" id="watermark">
				<label class="form-field"><span>Watermark</span>
					<input class="field" id="watermark-text" value="${esc(S.watermark)}" maxlength="60" placeholder="© ${esc(S.photographer)}"></label>
				<button class="btn-small" type="submit">Save</button>
			</form>
			<p class="admin-hint">Drawn on the display copy of photos uploaded from now on, not on thumbnails or originals. Leave empty for none.</p>
			<p class="admin-hint">Lost a phone or laptop that was logged in?
				<button type="button" class="link-btn" id="logout-all">Log out on all devices</button></p>
			${S.ownPassword && !S.asOwner ? `
			<p class="admin-hint">Admin password:
				<button type="button" class="link-btn" id="change-password" aria-expanded="false" aria-controls="account-password">Change password</button></p>
			<form class="password-form" id="account-password" hidden>
				<label class="form-field"><span>Current password</span>
					<input class="field" type="password" id="current-password" maxlength="200" autocomplete="current-password" required></label>
				<label class="form-field"><span>New password, at least 12 characters</span>
					<input class="field" type="password" id="account-new" minlength="12" maxlength="200" autocomplete="new-password" required></label>
				<label class="form-field"><span>Repeat new password</span>
					<input class="field" type="password" id="account-repeat" maxlength="200" autocomplete="new-password" required></label>
				<label class="check"><input type="checkbox" id="account-show"> Show</label>
				<button class="btn-small" type="submit">Save password</button>
				<button class="btn-small" type="button" id="account-cancel">Cancel</button>
				<p class="login-error" id="account-error" role="alert"></p>
			</form>` : ''}

			<h2 class="admin-h">Public home page</h2>
			<div class="folder-row">
				<div class="folder-info">
					<span class="folder-name">Home</span>
					<span class="folder-meta">${plural(publicAlbums.length, 'album')}</span>
				</div>
				<input class="field link-field" readonly aria-label="Link" value="${esc(location.origin + '/')}">
				<div class="row-actions">
					<button class="btn-small" data-copy>Copy link</button>
					<button class="btn-small" data-qr="${esc(S.photographer)}">QR code</button>
					<a class="btn-small" href="/" target="_blank" rel="noopener">Open</a>
				</div>
				${coverChooser('home', 0, S.homeCovers.map(c => c.id), S.homeCovers[0]?.key, publicAlbums)}
			</div>

			<h2 class="admin-h">Albums</h2>
			<form class="inline-form" id="new-album">
				<label class="form-field"><span>New album</span>
					<input class="field" id="album-title" maxlength="120" required></label>
				<label class="form-field"><span>Date</span>
					<input class="field" id="album-date" type="date" value="${today}"></label>
				<label class="form-field"><span>Shown on</span>
					${whereSelect('album-where', 'hidden')}</label>
				<button class="btn-small" type="submit">Create</button>
			</form>
			${S.albums.length ? `<input class="field list-search" id="albums-search" type="search" placeholder="Search albums" aria-label="Search albums" value="${esc(queries.albums)}">` : ''}
			<p class="admin-hint" id="albums-empty" hidden>No albums match.</p>
			${S.albums.length > 1 ? '<p class="admin-hint">Drag ⠿ to set the order albums appear in.</p>' : ''}
			<ul class="folder-list" id="albums-list">
				${S.albums.map(a => `
					<li class="album-row" data-id="${a.id}" data-search="${esc(searchText(`${a.title} ${a.date ? `${a.date} ${dayText(a.date)}` : ''} ${whereLabel(a)}`))}">
						${gripHtml}
						<a class="album-thumb" href="#album/${a.id}">${a.cover ? `<img src="${img(a.cover, 't')}" alt="">` : ''}</a>
						<div class="folder-info">
							<a class="folder-name" href="#album/${a.id}">${esc(a.title)}</a>
							<span class="folder-meta">${[
								a.date && esc(dayText(a.date)),
								plural(a.count, 'photo'),
								esc(whereLabel(a)),
								plural(a.views, 'view'),
								plural(a.downloads, 'download'),
								a.downloads_off && 'downloads off',
							].filter(Boolean).join(' · ')}</span>
						</div>
						<div class="row-actions">
							<a class="btn-small" href="#album/${a.id}">Edit</a>
							<a class="btn-small" href="${albumUrl(a)}" target="_blank" rel="noopener">Open</a>
						</div>
					</li>`).join('') || '<li class="admin-hint">No albums yet.</li>'}
			</ul>

			<h2 class="admin-h">Private folders</h2>
			<p class="admin-hint">People you share a folder with see its name on the cover, so name it for them. Anyone with a folder link can open it, unless you set a password. Photos go into albums: edit a folder and use + New album, or move an existing album in from its settings.</p>
			${S.folders.length ? `<input class="field list-search" id="folders-search" type="search" placeholder="Search folders or their albums" aria-label="Search folders or their albums" value="${esc(queries.folders)}">` : ''}
			<p class="admin-hint" id="folders-empty" hidden>No folders match.</p>
			<ul class="folder-list" id="folders-list">
				${S.folders.map(f => {
					const albums = S.albums.filter(a => a.folder_id === f.id);
					const cover = f.cover_key || albums.find(a => a.cover)?.cover;
					return `
					<li class="album-row no-grip" data-search="${esc(searchText([f.title, ...albums.map(a => a.title)].join(' ')))}">
						<a class="album-thumb" href="#folder/${f.id}">${cover ? `<img src="${img(cover, 't')}" alt="">` : ''}</a>
						<div class="folder-info">
							<a class="folder-name" href="#folder/${f.id}">${ICON.folder}${esc(f.title)}</a>
							<span class="folder-meta">${folderMeta(f, albums)}</span>
						</div>
						<div class="row-actions">
							<a class="btn-small" href="#folder/${f.id}">Edit</a>
							<a class="btn-small" href="/f/${f.token}" target="_blank" rel="noopener">Open</a>
						</div>
					</li>`;
				}).join('') || '<li class="admin-hint">No folders yet.</li>'}
			</ul>
			<form class="inline-form" id="new-folder">
				<label class="form-field"><span>New folder</span>
					<input class="field" id="folder-title" placeholder="A name or an event" maxlength="120" required></label>
				<button class="btn-small" type="submit">Create folder</button>
			</form>

			${trashHtml()}
		</main>`;

	bindHeader();
	bindCoverPickers();

	bindLinks();
	bindSearch('albums');
	bindSearch('folders');
	bindTrash();

	const albumsList = document.getElementById('albums-list');
	makeSortable(albumsList, ids => run(async () => {
		await api('albums/order', { method: 'PUT', body: { ids } });
		ids.forEach((albumId, i) => { S.albums.find(a => a.id === albumId).sort = i + 1; });
		S.albums.sort((x, y) => x.sort - y.sort);
		toast('Order saved');
	}));

	document.getElementById('strip-gps').onchange = e => run(async () => {
		await api('strip-gps', { method: 'PUT', body: { on: e.target.checked } });
		S.stripGps = e.target.checked;
		toast('Saved');
	});

	document.getElementById('new-album').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			const { id } = await api('albums', {
				method: 'POST',
				body: {
					title: document.getElementById('album-title').value,
					date: document.getElementById('album-date').value,
					...parseWhere(document.getElementById('album-where').value),
				},
			});
			S = await api('state');
			location.hash = `album/${id}`;
		});
	});

	document.getElementById('watermark').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			const text = document.getElementById('watermark-text').value.trim();
			await api('watermark', { method: 'PUT', body: { text } });
			S.watermark = text;
			toast(text ? 'Watermark saved, used for new uploads' : 'Watermark off');
		});
	});

	document.getElementById('logout-all').onclick = () => run(async () => {
		if (!(await ask({ title: 'Log out on every device?', text: 'This one too.', action: 'Log out' }))) return;
		await api('logout-all', { method: 'POST' });
		renderLogin();
	});

	// Only on a site with several clients, where the password is the client's own.
	const accountForm = document.getElementById('account-password');
	if (accountForm) {
		const toggle = document.getElementById('change-password');
		const fields = ['current-password', 'account-new', 'account-repeat'].map(id => document.getElementById(id));
		const error = document.getElementById('account-error');
		const show = open => {
			accountForm.hidden = !open;
			toggle.setAttribute('aria-expanded', String(open));
			if (open) fields[0].focus();
			else { accountForm.reset(); error.textContent = ''; fields.forEach(f => { f.type = 'password'; }); }
		};
		toggle.onclick = () => show(accountForm.hidden);
		document.getElementById('account-cancel').onclick = () => show(false);
		document.getElementById('account-show').onchange = e => fields.forEach(f => { f.type = e.target.checked ? 'text' : 'password'; });
		accountForm.onsubmit = async e => {
			e.preventDefault();
			const password = chosenPassword(fields[1], fields[2], error);
			if (!password) return;
			try {
				await api('password', { method: 'PUT', body: { current: fields[0].value, password } });
				show(false);
				toast('Password changed. Other devices are logged out.');
			} catch (err) {
				// Shown next to the form, where the mistake is (a wrong current password, mostly).
				if (!(err instanceof LoginNeeded)) error.textContent = err.message;
			}
		};
	}

	document.getElementById('site-name').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			const name = document.getElementById('site-name-value').value;
			await api('site-name', { method: 'PUT', body: { name } });
			S.photographer = name.trim();
			toast('Saved');
		});
	});

	document.getElementById('new-folder').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			const { id } = await api('folders', { method: 'POST', body: { title: document.getElementById('folder-title').value } });
			location.hash = `folder/${id}`; // straight to its link and settings
		});
	});
}

/* Folder editor */

function renderFolder(id) {
	const f = folderOf(id);
	if (!f) { location.hash = ''; return; }
	const albums = S.albums.filter(a => a.folder_id === id);
	document.title = `${f.title} · Admin`;

	app.innerHTML = `
		${header()}
		<main class="admin">
			<p><a class="btn-small" href="#">← All folders</a></p>

			<h2 class="admin-h">Folder</h2>
			<div class="album-cover">${coverChooser('folder', id, [f.cover_photo_id], f.cover_key, albums)}</div>
			<form class="album-form" id="folder-form">
				<label class="label" for="title">Name <small>(people you share it with see it on the cover)</small></label>
				<input class="field" id="title" value="${esc(f.title)}" maxlength="120" required>
				<div class="row-actions"><button class="btn-small" type="submit">Save name</button></div>
			</form>

			<h2 class="admin-h">Link <span class="folder-meta">${folderMeta(f, albums)}</span></h2>
			<div class="folder-row link-row">
				<input class="field link-field" readonly aria-label="Link" value="${esc(`${location.origin}/f/${f.token}`)}">
				<div class="row-actions">
					<button class="btn-small" data-copy>Copy link</button>
					<button class="btn-small" data-qr="${esc(f.title)}">QR code</button>
					<a class="btn-small" href="/f/${f.token}" target="_blank" rel="noopener">Open folder</a>
					<button class="btn-small" data-act="relink" title="The old link stops working">New link</button>
				</div>
				<div class="folder-settings">
					<span class="setting">Password: <b>${f.has_password ? 'on' : 'off'}</b>
						<button type="button" class="link-btn" data-act="password">${f.has_password ? 'Change' : 'Set'}</button>
						${f.has_password ? '<button type="button" class="link-btn" data-act="nopassword">Remove</button>' : ''}</span>
					<label class="setting">Link works until
						<input class="field date-field" type="date" data-setting="expires_at" value="${esc(f.expires_at || '')}">
						${f.expires_at ? '<button type="button" class="link-btn" data-act="noexpiry">No expiry</button>' : ''}</label>
					<label class="setting" title="Off hides the buttons and blocks the full-size originals; photos on screen can still be saved"><input type="checkbox" data-setting="downloads"${f.downloads_off ? '' : ' checked'}> Allow downloads</label>
				</div>
				<form class="password-form" id="password-form" hidden>
					<label class="form-field"><span>New password, at least 4 characters</span>
						<input class="field" type="password" id="new-password" minlength="4" maxlength="100" autocomplete="new-password" required></label>
					<label class="check"><input type="checkbox" id="show-password"> Show</label>
					<button class="btn-small" type="submit">Save password</button>
					<button class="btn-small" type="button" id="password-cancel">Cancel</button>
				</form>
				${f.favorites ? `<details class="favorites" id="favorites">
					<summary>${ICON.heart} ${plural(f.favorites, 'photo')} picked as favourites <small>Show</small></summary>
					<div class="fav-list">Loading…</div>
				</details>` : ''}
			</div>

			<h2 class="admin-h">Albums <span class="folder-meta">${plural(albums.length, 'album')}</span></h2>
			<form class="inline-form" id="new-album">
				<label class="form-field"><span>New album in this folder</span>
					<input class="field" id="album-title" maxlength="120" required></label>
				<button class="btn-small" type="submit">+ New album</button>
			</form>
			<ul class="folder-list">
				${albums.map(a => `
					<li class="album-row no-grip">
						<a class="album-thumb" href="#album/${a.id}">${a.cover ? `<img src="${img(a.cover, 't')}" alt="">` : ''}</a>
						<div class="folder-info">
							<a class="folder-name" href="#album/${a.id}">${esc(a.title)}</a>
							<span class="folder-meta">${[a.date && esc(dayText(a.date)), plural(a.count, 'photo'), plural(a.views, 'view'), plural(a.downloads, 'download'), a.downloads_off && 'downloads off'].filter(Boolean).join(' · ')}</span>
						</div>
						<div class="row-actions">
							<a class="btn-small" href="#album/${a.id}">Edit</a>
							<a class="btn-small" href="${albumUrl(a)}" target="_blank" rel="noopener">Open</a>
						</div>
					</li>`).join('') || '<li class="admin-hint">No albums yet. Add one, then upload photos into it. Existing albums move in from their own settings (Shown on).</li>'}
			</ul>

			<h2 class="admin-h">Danger zone</h2>
			<button class="btn-small danger" data-act="delete">Delete folder</button>
			<p class="admin-hint">Its albums and photos are kept: they become hidden albums. Its link, its password and the favourites people picked in it are gone for good.</p>
		</main>`;

	bindHeader();
	bindCoverPickers();
	bindLinks();

	document.getElementById('folder-form').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			await api(`folders/${id}`, { method: 'PATCH', body: { title: document.getElementById('title').value } });
			toast('Saved');
			await refresh();
		});
	});

	document.getElementById('new-album').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			const { id: albumId } = await api('albums', {
				method: 'POST',
				body: { title: document.getElementById('album-title').value, date: new Date().toISOString().slice(0, 10), folder_id: id, hidden: false },
			});
			S = await api('state');
			location.hash = `album/${albumId}`; // straight to the upload area
		});
	});

	app.querySelectorAll('[data-act]').forEach(btn => {
		btn.onclick = () => run(async () => {
			const act = btn.dataset.act;
			if (act === 'relink') {
				if (!(await ask({
					title: `Make a new link for "${f.title}"?`,
					text: 'The old link stops working for everyone who has it.',
					action: 'Make new link',
					danger: true,
				}))) return;
				await api(`folders/${id}`, { method: 'PATCH', body: { relink: true } });
			}
			if (act === 'delete') {
				if (!(await ask({
					title: `Delete the folder "${f.title}"?`,
					text: `Its link stops working${f.favorites ? `, and the favourites people picked (${plural(f.favorites, 'photo')}) are gone for good` : ''}.`
						+ (albums.length ? ` ${albums.length === 1 ? 'Its album is' : `Its ${plural(albums.length, 'album')} are`} kept, hidden.` : ''),
					action: 'Delete',
					danger: true,
				}))) return;
				await api(`folders/${id}`, { method: 'DELETE' });
				toast('Folder deleted');
				location.hash = '';
				return;
			}
			if (act === 'password') {
				pwForm.hidden = false;
				pwInput.focus();
				return;
			}
			if (act === 'nopassword') {
				if (!(await ask({
					title: `Remove the password of "${f.title}"?`,
					text: 'Anyone with the link can open it then. The old password cannot be brought back, only a new one set.',
					action: 'Remove',
					danger: true,
				}))) return;
				await api(`folders/${id}`, { method: 'PATCH', body: { password: null } });
			}
			if (act === 'noexpiry') await api(`folders/${id}`, { method: 'PATCH', body: { expires_at: null } });
			await refresh();
		});
	});

	const pwForm = document.getElementById('password-form');
	const pwInput = document.getElementById('new-password');
	document.getElementById('show-password').onchange = e => { pwInput.type = e.target.checked ? 'text' : 'password'; };
	document.getElementById('password-cancel').onclick = () => { pwForm.hidden = true; pwInput.value = ''; };
	pwForm.onsubmit = e => {
		e.preventDefault();
		run(async () => {
			if (f.has_password && !(await ask({
				title: `Change the password of "${f.title}"?`,
				text: 'Everyone who opened it with the old one has to enter the new one.',
				action: 'Change',
			}))) return;
			await api(`folders/${id}`, { method: 'PATCH', body: { password: pwInput.value } });
			toast('Password set');
			await refresh();
		});
	};

	// Expiry date and the downloads switch save as soon as they change.
	app.querySelectorAll('[data-setting]').forEach(input => {
		input.onchange = () => run(async () => {
			const body = input.dataset.setting === 'downloads'
				? { downloads_off: !input.checked }
				: { expires_at: input.value || null };
			await api(`folders/${id}`, { method: 'PATCH', body });
			await refresh();
			toast('Saved');
		});
	});

	// Favourites load when opened: thumbnails with who picked them, and the file names to copy for editing.
	const box = document.getElementById('favorites');
	box?.addEventListener('toggle', () => {
		if (!box.open || box.dataset.loaded) return;
		box.dataset.loaded = '1';
		run(async () => {
			const { photos } = await api(`folders/${id}/favorites`);
			box.querySelector('.fav-list').innerHTML = `
				<div class="fav-grid">
					${photos.map(p => `
						<figure>
							<img src="${img(p.key, 't')}" alt="" loading="lazy">
							<figcaption>${esc(p.name)}<br><small>${esc(p.album)} · ${esc(p.clients)}</small></figcaption>
						</figure>`).join('')}
				</div>
				<button type="button" class="btn-small" data-copy-names>Copy file names</button>`;
			box.querySelector('[data-copy-names]').onclick = async e => {
				const names = photos.map(p => p.name).join('\n');
				try { await navigator.clipboard.writeText(names); e.target.textContent = 'Copied'; } catch { prompt('File names', names); }
			};
		});
	});
}

/* Album editor */

async function renderAlbum(id) {
	const { album: a, photos } = await api(`albums/${id}`);
	document.title = `${a.title} · Admin`;

	app.innerHTML = `
		${header()}
		<main class="admin">
			<p><a class="btn-small" href="${a.folder_id ? `#folder/${a.folder_id}` : '#'}" id="back">← ${folderOf(a.folder_id) ? `Folder: ${esc(folderOf(a.folder_id).title)}` : 'All albums'}</a></p>

			<h2 class="admin-h">Album</h2>
			<div class="album-cover" id="album-cover"></div>
			<form class="album-form" id="album-form">
				<label class="label" for="title">Title</label>
				<input class="field" id="title" value="${esc(a.title)}" maxlength="120" required>
				<label class="label" for="date">Date</label>
				<input class="field" id="date" type="date" value="${esc(a.date || '')}">
				<label class="label" for="where">Shown on</label>
				${whereSelect('where', whereValue(a))}
				<label class="check"><input type="checkbox" id="downloads"${a.downloads_off ? '' : ' checked'}>
					<span>Allow downloads <small>(off hides the buttons and blocks the full-size original and its zoom; photos on screen can still be saved)</small></span></label>
				${folderOf(a.folder_id)?.downloads_off ? `<p class="admin-hint">Downloads are off for its folder "${esc(folderOf(a.folder_id).title)}", which blocks them here too.</p>` : ''}
				<div class="row-actions">
					<button class="btn-small" type="submit">Save details</button>
					<a class="btn-small" href="${albumUrl(a)}" target="_blank" rel="noopener">Open album</a>
				</div>
			</form>

			<h2 class="admin-h">Photos <span class="folder-meta" id="count">${plural(photos.length, 'photo')}</span></h2>
			<label class="dropzone" id="dropzone">
				<input type="file" id="files" multiple accept="image/jpeg,image/png,image/webp">
				<span>Drop photos here or click to choose</span>
				<small id="progress">JPEG, PNG or WebP. Originals are kept for download.</small>
			</label>
			<p class="admin-hint">Cover, order and deletions save at once. Drag ⠿ to reorder. The same photo is never added twice.
				<button type="button" class="link-btn" id="sort-taken">Sort by date taken</button> ·
				<button type="button" class="link-btn" id="select-mode">Select photos</button> ·
				<span class="size-switch" id="size-switch">Size
					${['s', 'm', 'l'].map(z => `<button type="button" class="link-btn" data-size="${z}">${z.toUpperCase()}</button>`).join('')}</span></p>
			<div class="select-bar" id="select-bar" hidden>
				<span id="select-count">Tap photos to select</span>
				<button type="button" class="link-btn" id="select-all">Select all</button>
				<select class="field" id="move-to" aria-label="Move to album">
					<option value="">Move to album…</option>
					${S.albums.filter(x => x.id !== id).map(x => `<option value="${x.id}">${esc(x.title)} (${esc(whereLabel(x))})</option>`).join('')}
				</select>
				<button type="button" class="btn-small" id="move-selected">Move</button>
				<button type="button" class="btn-small danger" id="delete-selected">Delete</button>
				<button type="button" class="btn-small primary" id="select-done">Done</button>
			</div>
			<div class="photo-grid" id="photos"></div>

			<h2 class="admin-h">Danger zone</h2>
			<button class="btn-small danger" id="delete-album">Delete album and all its photos</button>
			<p class="admin-hint">Deleted photos and albums go to the trash on the main page for ${S.trashDays} days.</p>
		</main>`;

	bindHeader();
	// Back from an album in a folder goes to that folder's page (as now chosen in Shown on).
	document.getElementById('back').onclick = e => {
		e.preventDefault();
		const { folder_id } = parseWhere(document.getElementById('where').value);
		location.hash = folder_id ? `folder/${folder_id}` : '';
	};
	const grid = document.getElementById('photos');
	let coverId = a.cover_photo_id || photos[0]?.id;

	const cell = p => `
		<div class="photo-cell${p.id === coverId ? ' selected' : ''}" data-id="${p.id}" style="--r:${ratio(p)}">
			<img src="${img(p.key, 't')}" alt="" loading="lazy">
			${gripHtml}
			<span class="cover-badge">✓ Cover</span>
			<div class="photo-actions">
				<button class="btn-small" data-open>Open</button>
				<button class="btn-small danger" data-delete>Delete</button>
			</div>
		</div>`;
	grid.innerHTML = photos.map(cell).join('');

	// Photos in the order shown in the grid (after drags, uploads and deletions).
	const inOrder = () => [...grid.children].map(el => photos.find(p => p.id === Number(el.dataset.id))).filter(Boolean);

	// Cover chooser at the top, same as on the home page and folders; redrawn when photos change.
	const setCover = photoId => {
		coverId = photoId;
		grid.querySelectorAll('.photo-cell').forEach(x => x.classList.toggle('selected', Number(x.dataset.id) === photoId));
	};
	// These three do nothing once another page is open: an upload, a delete or a move goes on there, and that page may
	// have elements of the same names.
	const drawCoverRow = () => {
		if (!grid.isConnected) return;
		document.getElementById('album-cover').innerHTML = coverPicker('album', id, [coverId], inOrder());
		bindCoverPickers(setCover);
	};
	drawCoverRow();
	// The photos as they are on the server, after an undo.
	const reload = async () => {
		const before = new Set(photos.map(p => p.id));
		const now = await api(`albums/${id}`);
		if (!grid.isConnected) return;
		// An upload may have saved photos while this was read: they stay, at the end.
		const known = new Set(now.photos.map(p => p.id));
		const added = photos.filter(p => !before.has(p.id) && !known.has(p.id));
		photos.splice(0, photos.length, ...now.photos, ...added);
		coverId = now.album.cover_photo_id || photos[0]?.id;
		grid.innerHTML = photos.map(cell).join('');
		drawCoverRow();
		updateCount();
		showPicked();
	};
	openAlbum = { id, grid, reload };
	// Photo count with how many are landscape and portrait, to help mix them when ordering.
	const updateCount = () => {
		if (!grid.isConnected) return;
		const list = inOrder();
		const wide = list.filter(p => p.w > p.h).length;
		const tall = list.filter(p => p.h > p.w).length;
		document.getElementById('count').textContent =
			[plural(list.length, 'photo'), wide && `${wide} landscape`, tall && `${tall} portrait`].filter(Boolean).join(' · ');
	};
	updateCount();

	// Row height: small to see many photos at once, large to check them. Remembered in this browser.
	const sizes = document.getElementById('size-switch');
	const setSize = z => {
		grid.dataset.size = z;
		sizes.querySelectorAll('[data-size]').forEach(b => b.classList.toggle('active', b.dataset.size === z));
		try { localStorage.setItem('photoSize', z); } catch {}
	};
	let savedSize = 'm';
	try { savedSize = localStorage.getItem('photoSize') || 'm'; } catch {}
	setSize(['s', 'm', 'l'].includes(savedSize) ? savedSize : 'm');
	sizes.onclick = e => { const b = e.target.closest('[data-size]'); if (b) setSize(b.dataset.size); };

	const saveOrder = ids => api(`albums/${id}/order`, { method: 'PUT', body: { ids } });
	makeSortable(grid, ids => run(async () => {
		await saveOrder(ids);
		drawCoverRow();
		toast('Order saved');
	}));

	// Oldest first by EXIF date taken; photos without a date keep their order at the end.
	document.getElementById('sort-taken').onclick = () => run(async () => {
		const byId = new Map(photos.map(p => [p.id, p]));
		const current = [...grid.children].map(el => Number(el.dataset.id));
		const dated = current.filter(pid => byId.get(pid)?.taken_at);
		if (!dated.length) return toast('No dates found. Dates are read from JPEG photos uploaded from now on.');
		dated.sort((x, y) => byId.get(x).taken_at.localeCompare(byId.get(y).taken_at));
		const ids = [...dated, ...current.filter(pid => !byId.get(pid)?.taken_at)];
		// A second click must not replace the "Undo" of the first with one that changes nothing.
		if (ids.join() === current.join()) {
			if (!toast.el?.childElementCount) toast('Already sorted by date taken');
			return;
		}
		await saveOrder(ids);
		ids.forEach(pid => grid.appendChild(grid.querySelector(`[data-id="${pid}"]`)));
		drawCoverRow();
		toast('Sorted by date taken', { undo: () => run(async () => {
			await saveOrder(current);
			await showChanged();
			toast('Back in the order before');
		}) });
	});

	// Takes photos off this page after a delete or a move.
	const dropPhotos = ids => {
		for (const pid of ids) {
			grid.querySelector(`[data-id="${pid}"]`)?.remove();
			const i = photos.findIndex(p => p.id === pid);
			if (i >= 0) photos.splice(i, 1);
		}
		// Without a chosen cover the album uses its first photo, as the server does.
		if (ids.includes(coverId)) setCover(inOrder()[0]?.id);
		drawCoverRow();
		updateCount();
	};

	// Select mode: taps pick photos instead of opening them, for moving or deleting many at once.
	const bar = document.getElementById('select-bar');
	const picked = () => [...grid.querySelectorAll('.photo-cell.picked')].map(el => Number(el.dataset.id));
	const showPicked = () => {
		if (!grid.isConnected) return;
		const n = picked().length;
		document.getElementById('select-count').textContent = n ? `${plural(n, 'photo')} selected` : 'Tap photos to select';
	};
	const selectMode = on => {
		grid.classList.toggle('selecting', on);
		bar.hidden = !on;
		if (!on) grid.querySelectorAll('.picked').forEach(el => el.classList.remove('picked'));
		showPicked();
	};
	document.getElementById('select-mode').onclick = () => selectMode(true);
	document.getElementById('select-done').onclick = () => selectMode(false);
	document.getElementById('select-all').onclick = () => {
		grid.querySelectorAll('.photo-cell').forEach(el => el.classList.add('picked'));
		showPicked();
	};
	// A big selection goes to the server in parts (its limit per request, see PHOTOS_PER_REQUEST there), in
	// order. Each part is done completely or not at all and leaves the page as soon as it is done, so after an
	// error or Cancel partway the page shows exactly what is left. Answers what the server said to each part, and
	// what to tell: "5 photos", or "1,000 of 5,000 photos" with the reason; null when nothing was done.
	const inParts = async (ids, doing, send) => {
		if (working) {
			toast('Wait for the current action to finish');
			return null;
		}
		working = true;
		const job = ids.length > PHOTOS_PER_REQUEST ? startJob(doing, ids.length) : null;
		const answers = [];
		let done = 0;
		let reason = '';
		try {
			while (done < ids.length && !job?.stopped) {
				const part = ids.slice(done, done + PHOTOS_PER_REQUEST);
				answers.push(await send(part));
				done += part.length;
				dropPhotos(part);
				job?.update(done);
			}
		} catch (e) {
			// What was done before stays done, and can be undone.
			if (!done || e instanceof LoginNeeded) throw e;
			reason = e.message;
		} finally {
			working = false;
			job?.end();
			showPicked();
		}
		// Finished on another page: that one may show these photos, or how many there are.
		if (!grid.isConnected) await showChanged().catch(() => {});
		return done ? { answers, what: done === ids.length ? plural(done, 'photo') : `${count(done)} of ${plural(ids.length, 'photo')}`, reason: reason && ` (${reason})` } : null;
	};
	const deletePhotos = ids => run(async () => {
		const r = await inParts(ids, 'Deleting', part => api('photos/delete', { method: 'POST', body: { ids: part } }));
		if (r) toast(`${r.what} moved to the trash${r.reason}`, { undo: () => undoDelete(r.answers.flatMap(x => x.trash)) });
	});
	document.getElementById('delete-selected').onclick = () => {
		const ids = picked();
		if (ids.length) deletePhotos(ids);
		else toast('Select photos first');
	};
	document.getElementById('move-selected').onclick = () => run(async () => {
		const chosen = new Set(picked());
		const ids = inOrder().map(p => p.id).filter(pid => chosen.has(pid));
		const target = Number(document.getElementById('move-to').value);
		if (!ids.length) return toast('Select photos first');
		if (!target) return toast('Choose the album to move them to');
		const name = S.albums.find(x => x.id === target)?.title || 'the album';
		const r = await inParts(ids, 'Moving', part => api('photos/move', { method: 'POST', body: { ids: part, album_id: target } }));
		if (r) toast(`${r.what} moved to "${name}"${r.reason}`, { undo: () => undoMove(r.answers) });
	});

	grid.addEventListener('click', e => {
		const c = e.target.closest('.photo-cell');
		if (!c) return;
		const photoId = Number(c.dataset.id);
		if (grid.classList.contains('selecting')) {
			c.classList.toggle('picked');
			return showPicked();
		}
		if (e.target.closest('[data-open]') || (e.target.tagName === 'IMG' && !e.target.closest('.photo-actions'))) {
			const list = inOrder();
			previewPhotos(list, list.findIndex(p => p.id === photoId));
		}
		if (e.target.closest('[data-delete]')) deletePhotos([photoId]);
	});

	document.getElementById('album-form').addEventListener('submit', e => {
		e.preventDefault();
		run(async () => {
			await api(`albums/${id}`, {
				method: 'PATCH',
				body: {
					title: document.getElementById('title').value,
					date: document.getElementById('date').value,
					downloads_off: !document.getElementById('downloads').checked,
					...parseWhere(document.getElementById('where').value),
				},
			});
			S = await api('state');
			toast('Saved');
		});
	});

	document.getElementById('delete-album').onclick = e => run(async () => {
		if (busy || working) return toast('Wait until the upload, delete or move has finished');
		const button = e.target;
		button.disabled = true; // a second click would answer "Not found" in place of "Undo"
		let trash;
		try {
			({ trash } = await api(`albums/${id}`, { method: 'DELETE' }));
		} catch (error) {
			button.disabled = false;
			throw error;
		}
		location.hash = '';
		toast(`"${a.title}" moved to the trash`, { undo: () => run(async () => {
			await api(`trash/${trash}/restore`, { method: 'POST' });
			await showChanged();
			toast('Album restored');
		}) });
	});

	const zone = document.getElementById('dropzone');
	const input = document.getElementById('files');
	input.onchange = () => upload([...input.files]);
	zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
	zone.addEventListener('dragleave', () => zone.classList.remove('over'));
	zone.addEventListener('drop', e => {
		e.preventDefault();
		zone.classList.remove('over');
		upload([...e.dataTransfer.files]);
	});

	// Uploads run 3 at a time and keep going if the admin opens another page of the admin; only this page's grid
	// is updated, and only while it is still on screen. Photos end up in the order the files were chosen.
	// The same file twice (already in the album, or chosen twice) is skipped.
	// Uploaded photos are added to the album in saves of up to SAVE_BATCH, one request each: when a save is full,
	// SAVE_WAIT after the first photo waits (so photos keep appearing on slow connections), and at the end.
	const PARALLEL = 3;
	let busy = false;
	async function upload(files) {
		files = files.filter(f => PHOTO_TYPES.test(f.type));
		if (!files.length) return toast('Choose JPEG, PNG or WebP photos');
		if (S.status && S.status !== 'active') {
			input.value = '';
			return toast('This gallery is paused: uploads are off');
		}
		if (busy) {
			input.value = '';
			return toast('Wait for the current upload to finish, then add these');
		}
		busy = true;
		uploading++;
		const progress = document.getElementById('progress');
		const here = () => grid.isConnected;
		const added = new Array(files.length); // by file position
		const finishOrder = [];
		const failed = [];
		const seen = new Set(photos.map(p => p.hash).filter(Boolean));
		let skipped = 0;
		let next = 0;
		let processed = 0; // files uploaded, skipped or failed
		let stopped = false;
		// The server refused for the storage limit or a pause: no more files are sent, and nothing is tried again.
		// What was saved before stays. refused: files that were sent and turned away.
		let full = '';
		let refused = 0;
		let orderNote = '';
		const status = () => {
			progress.textContent = `Uploading ${Math.min(processed + 1, files.length)} / ${files.length}` + (skipped ? ` · ${skipped} already in the album` : '');
		};

		// Uploaded, not yet saved: { i (file position), item (key, size, date, fingerprint) }.
		const pending = [];
		// The first save waits for the storage to be counted if that is due (a tab left open overnight, or files
		// removed from the trash since): a save adds its files to that number and writes it into the day's record
		// for the billing. Files go up meanwhile. If the count does not work, the upload goes on without it.
		let saving = recount({ ifStale: true });
		let timer = null;
		const save = async batch => {
			let res;
			for (let attempt = 0; !res; attempt++) {
				try {
					res = await api(`albums/${id}/photos`, { method: 'POST', body: { photos: batch.map(b => b.item) } });
				} catch (e) {
					if (e instanceof LoginNeeded) { stopped = true; return; }
					// One retry for a dropped connection; the server answers a repeated save with the photos it already added.
					if (attempt === 0 && !e.status) continue;
					if (e.data?.paused) { full = e.message; refused += batch.length; return; }
					batch.forEach(b => failed.push(`${files[b.i].name} (${e.message})`));
					return;
				}
			}
			res.photos.forEach((p, n) => {
				const { i } = batch[n];
				if (p.duplicate) { skipped++; return; }
				if (p.limit) { full = p.error; refused++; return; }
				if (p.error) { failed.push(`${files[i].name} (${p.error})`); return; }
				added[i] = p;
				finishOrder.push(p.id);
				if (photos.some(x => x.id === p.id)) return; // read from the server already, by an undo meanwhile
				photos.push(p);
				if (!coverId) coverId = p.id;
				if (here()) {
					grid.insertAdjacentHTML('beforeend', cell(p));
					updateCount();
				}
			});
			status();
		};
		// Saves run one after another, so photos are added in the order they were saved.
		const flush = () => {
			clearTimeout(timer);
			timer = null;
			if (!pending.length) return;
			const batch = pending.splice(0, SAVE_BATCH);
			saving = saving.then(() => save(batch));
			if (pending.length) timer = setTimeout(flush, SAVE_WAIT);
		};

		const worker = async () => {
			while (!stopped && !full && next < files.length) {
				const i = next++;
				status();
				try {
					const item = await uploadOne(files[i], seen, photos);
					if (!item) { skipped++; continue; }
					pending.push({ i, item });
					if (pending.length >= SAVE_BATCH) flush();
					else if (!timer) timer = setTimeout(flush, SAVE_WAIT);
				} catch (e) {
					if (e instanceof LoginNeeded) { stopped = true; return; }
					if (e.refused) { full = e.message; refused++; continue; }
					failed.push(`${files[i].name} (${e.message})`);
				} finally {
					processed++;
				}
			}
		};
		try {
			// With a storage limit the files wait for that count too: right after the trash was emptied the old,
			// higher size would have them refused.
			if (S.limit) await saving;
			await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, worker));
			while (!stopped && pending.length) flush();
			clearTimeout(timer);
			await saving;
			// Parallel uploads finish in any order: put them back in the order the files were chosen, after the
			// photos as they are now (including any drag made meanwhile). The server writes only rows that moved.
			const wanted = added.filter(Boolean).map(p => p.id);
			if (!stopped && wanted.join() !== finishOrder.join()) {
				// The photos are saved by now: if only this last step fails, the summary still shows, with a note.
				try {
					const moved = new Set(wanted);
					await saveOrder([...inOrder().map(p => p.id).filter(pid => !moved.has(pid)), ...wanted]);
					if (here()) wanted.map(pid => grid.querySelector(`[data-id="${pid}"]`)).filter(Boolean).forEach(el => grid.appendChild(el));
				} catch (e) {
					if (e instanceof LoginNeeded) stopped = true;
					else orderNote = 'They are in the order they finished uploading, not the order chosen (the order could not be saved): drag them, or use Sort by date taken';
				}
			}
		} catch (e) {
			// Nothing above should fail, but an upload must never end without saying what happened.
			failed.push(`the upload stopped early (${e.message})`);
		} finally {
			busy = false;
			uploading--;
		}
		if (stopped) return;
		const parts = [`${plural(finishOrder.length, 'photo')} uploaded`];
		if (orderNote) parts.push(orderNote);
		if (skipped) parts.push(`${skipped} skipped, already in the album`);
		if (failed.length) parts.push(`failed: ${failed.join(', ')}`);
		let summary = `Done. ${parts.join('. ')}.`;
		if (full) {
			const left = refused + files.length - processed;
			summary = `Stopped. ${parts.join('. ')}. ${plural(left, 'photo')} not uploaded. ${full}`;
			// The storage line and its bar, the next time they show.
			S.storageStale = true;
		}
		if (!here()) return toast(`"${a.title}": ${summary}`, { long: true });
		input.value = '';
		progress.textContent = summary;
		drawCoverRow();
	}
}

// Uploaded photos are added to the album this many at a time (the server's limit, see SAVE_BATCH there),
// at the latest this long after the first one in a save finished uploading. Long enough that saves fill up on a
// real connection (a 4 s wait gave saves of 3 photos on the live site); the progress line counts every photo meanwhile.
const SAVE_BATCH = 15;
const SAVE_WAIT = 30000;

// Photos deleted or moved in one request (the server's limit, see PHOTOS_PER_REQUEST there).
const PHOTOS_PER_REQUEST = 1000;

// Photo formats the server accepts (it refuses SVG and other non-photo images).
const PHOTO_TYPES = /^image\/(jpeg|png|webp|avif|gif|heic|heif)$/;

// Width / height of a photo, kept between 0.25 and 4 so panoramas and odd files stay usable as tiles.
const ratio = p => (p.w > 0 && p.h > 0 ? Math.min(4, Math.max(0.25, p.w / p.h)) : 1).toFixed(3);

// Uploads in progress, so closing or reloading the tab asks first.
let uploading = 0;
window.addEventListener('beforeunload', e => {
	if (!uploading) return;
	e.preventDefault();
	e.returnValue = '';
});

/* Browser-side resizing: the server only stores files. */

async function resize(bitmap, maxEdge, quality, watermark = '') {
	let source = bitmap;
	let w = bitmap.width;
	let h = bitmap.height;
	const scale = Math.min(1, maxEdge / Math.max(w, h));
	const tw = Math.round(w * scale);
	const th = Math.round(h * scale);
	// Halve in steps first, one big jump looks soft.
	while (w / 2 > tw) {
		w = Math.round(w / 2);
		h = Math.round(h / 2);
		const step = document.createElement('canvas');
		step.width = w;
		step.height = h;
		step.getContext('2d').drawImage(source, 0, 0, w, h);
		source = step;
	}
	const canvas = document.createElement('canvas');
	canvas.width = tw;
	canvas.height = th;
	const g = canvas.getContext('2d');
	g.imageSmoothingQuality = 'high';
	g.drawImage(source, 0, 0, tw, th);
	if (watermark) await drawWatermark(canvas, watermark);
	return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not resize'))), 'image/jpeg', quality));
}

// Each file goes in its own request with the raw bytes as body, so the server streams it to storage.
async function putFile(key, size, blob, name) {
	const headers = { 'x-admin': '1', 'content-type': blob.type || 'image/jpeg' };
	if (name) headers['x-name'] = encodeURIComponent(name);
	const res = await fetch(`/api/admin/upload/${key}/${size}`, { method: 'PUT', headers, body: blob });
	if (res.status === 401) {
		renderLogin();
		throw new LoginNeeded();
	}
	if (!res.ok) {
		const data = await res.json().catch(() => ({}));
		throw Object.assign(new Error(data.error || `Upload failed (${res.status})`), { refused: Boolean(data.limit || data.paused) });
	}
}

// Fingerprint of the file exactly as chosen (before GPS removal), so the same photo is recognised again.
async function sha256Hex(buf) {
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Watermark text in the lower right corner of a display copy, sized to the photo.
async function drawWatermark(canvas, text) {
	const g = canvas.getContext('2d');
	const size = Math.max(14, Math.round(Math.min(canvas.width, canvas.height) * 0.032));
	await document.fonts.load(`500 ${size}px Montserrat`).catch(() => {});
	g.font = `500 ${size}px Montserrat, sans-serif`;
	g.textAlign = 'right';
	g.textBaseline = 'bottom';
	g.shadowColor = 'rgba(0, 0, 0, .45)';
	g.shadowBlur = size / 3;
	g.fillStyle = 'rgba(255, 255, 255, .78)';
	g.fillText(text, canvas.width - size, canvas.height - size * 0.8);
}

// A new photo's random key, made here like the server makes tokens: 20 unbiased base62 characters from the
// browser's secure random generator. The server refuses a key that is already in use.
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function newKey() {
	let out = '';
	while (out.length < 20) {
		for (const b of crypto.getRandomValues(new Uint8Array(20))) {
			if (b < 248 && out.length < 20) out += B62[b % 62];
		}
	}
	return out;
}

// Uploads one photo's three files; returns what the save step needs, or null when the same file is already in the
// album. The photo is added to the album later, in a save of up to SAVE_BATCH photos.
// seen: fingerprints in the album and earlier in this batch; photos: the album's photos (older ones have no fingerprint).
async function uploadOne(file, seen, photos) {
	const buf = await file.arrayBuffer();
	const hash = await sha256Hex(buf);
	if (seen.has(hash)) return null;
	seen.add(hash);

	let bitmap;
	try {
		bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
	} catch {
		seen.delete(hash);
		throw new Error('this browser cannot read the file');
	}
	const { width: w, height: h } = bitmap;
	// Photos uploaded before fingerprints existed: same file name and size counts as the same photo.
	if (photos.some(p => !p.hash && p.name === file.name && p.w === w && p.h === h)) {
		bitmap.close();
		return null;
	}
	const display = await resize(bitmap, 2400, 0.86, S.watermark);
	const thumb = await resize(bitmap, 900, 0.82);
	bitmap.close();

	// JPEG originals: read the date taken (for "Sort by date taken") and, if the setting is on, remove the location.
	let original = file;
	let taken = null;
	if (file.type === 'image/jpeg') {
		try {
			taken = readExif(buf)?.taken || null;
			if (S.stripGps) {
				stripGps(buf);
				original = new Blob([buf], { type: file.type });
			}
		} catch {
			// Unusual metadata layout: upload unchanged rather than risk a broken file.
		}
	}

	// The save step checks the fingerprint again (another tab or device may have added the photo meanwhile).
	const key = newKey();
	await putFile(key, 't', thumb);
	await putFile(key, 'd', display);
	await putFile(key, 'o', original, file.name);
	return { key, w, h, taken_at: taken, hash };
}

/* Routing */

async function refresh() {
	S = await api('state');
	route();
}

// The main list always reloads its data, so covers, counts and photos changed in an album editor show at once.
let fresh = false; // set by start(), which has just loaded the state
let shownHash = null;
function route() {
	// An invite link opened in a tab that already shows the admin changes only the hash.
	const invite = takeInvite();
	if (invite) return renderInvite(invite);
	const entry = takeEntry();
	if (entry) return enterAsOwner(entry);
	const m = location.hash.match(/^#album\/(\d+)$/);
	const folder = location.hash.match(/^#folder\/(\d+)$/);
	const justLoaded = fresh;
	fresh = false;
	// A new page starts at the top; a refresh of the same page keeps its place.
	const scrollTop = location.hash !== shownHash;
	shownHash = location.hash;
	run(async () => {
		if (m) await renderAlbum(Number(m[1]));
		else {
			if (!justLoaded) S = await api('state');
			if (location.hash === '#billing' && S.billing) await renderBilling();
			else if (folder) renderFolder(Number(folder[1]));
			else renderMain();
		}
		// On every page, also the album and folder pages (the billing page has done it already).
		recountIfStale();
		if (scrollTop) window.scrollTo(0, 0);
	});
}

async function start() {
	try {
		S = await api('state');
	} catch (e) {
		if (!(e instanceof LoginNeeded)) toast(e.message);
		return;
	}
	// A client's own tab icon; the public pages get theirs from the server.
	if (S.icon && !document.querySelector('link[rel="icon"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'icon', href: S.icon }));
	fresh = true;
	window.onhashchange = route;
	route();
}

const invite = takeInvite();
const entry = invite ? null : takeEntry();
if (invite) renderInvite(invite);
else if (entry) enterAsOwner(entry);
else start();
