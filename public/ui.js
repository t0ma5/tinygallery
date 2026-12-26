// Shared by the admin and the owner panel, loaded before them: messages with "Undo", questions, long jobs, dates.
// The pages ask for these files with ?v=N. Raise N in admin.html and owner.html when they change: on a domain that lets
// browsers keep scripts for hours (README, "Custom domain"), old and new files would otherwise meet on one page.

// One element for all messages, so a new one replaces the one before. undo: what "Undo" does; the message then
// stays 5 seconds, and longer while the mouse or the focus is on it.
function toast(message, { undo = null, long = false } = {}) {
	clearToast();
	let el = toast.el;
	if (!el) {
		el = toast.el = document.createElement('div');
		el.className = 'toast';
		el.setAttribute('role', 'status');
		// Only a mouse can rest on it: a finger never leaves, and the message would stay.
		el.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') clearTimeout(toast.timer); });
		el.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') toast.wait(); });
		el.addEventListener('focusin', () => clearTimeout(toast.timer));
		el.addEventListener('focusout', () => toast.wait());
		document.body.append(el);
	}
	const words = document.createElement('span');
	words.textContent = message;
	el.replaceChildren(words);
	if (undo) {
		const button = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Undo', title: 'Undo (Ctrl+Z)' });
		button.onclick = () => {
			clearToast();
			undo();
		};
		el.append(button);
	}
	toast.wait = () => {
		clearTimeout(toast.timer);
		if (el.childElementCount) toast.timer = setTimeout(clearToast, long ? 9000 : undo ? 5000 : 4000);
	};
	toast.wait();
}

// Ctrl+Z (or Cmd+Z) does what "Undo" in the message does: without a mouse it is too far away for 5 seconds. In a field
// it stays the field's own undo.
document.addEventListener('keydown', e => {
	if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
	if (e.target.closest?.('input:not([type="checkbox"]), textarea, select') || document.querySelector('dialog[open]')) return;
	const button = toast.el?.querySelector('button');
	if (!button) return;
	e.preventDefault();
	button.click();
});

// Also called when what "Undo" would bring back is gone for good.
function clearToast() {
	clearTimeout(toast.timer);
	toast.el?.replaceChildren();
}

// Asks before something that cannot be undone, in a box of the page. title: what happens; action: the word on the
// button; danger: something is lost for good. Answers true or false (Cancel, Escape).
function ask({ title, text = '', action, danger = false }) {
	return new Promise(resolve => {
		const box = document.createElement('dialog');
		box.className = 'ask';
		box.setAttribute('aria-labelledby', 'ask-title');
		box.innerHTML = `
			<h2 id="ask-title"></h2>
			<p></p>
			<div class="row-actions">
				<button type="button" class="btn-small" value="">Cancel</button>
				<button type="button" class="btn-small primary" value="yes"></button>
			</div>`;
		box.querySelector('h2').textContent = title;
		const p = box.querySelector('p');
		p.textContent = text;
		p.hidden = !text;
		const [cancel, yes] = box.querySelectorAll('button');
		yes.textContent = action;
		yes.classList.toggle('danger', danger);
		cancel.onclick = () => box.close('');
		yes.onclick = () => box.close('yes');
		// Escape closes without a value. The browser gives the focus back to the button that asked.
		box.addEventListener('close', () => {
			box.remove();
			resolve(box.returnValue === 'yes');
		});
		document.body.append(box);
		box.showModal(); // the focus is on Cancel, the first button
	});
}

// A row below the header while many things are done in parts: "Deleting 2,000 of 5,000", a line, Cancel. Cancel stops
// after the part that is under way; the caller looks at stopped between parts and calls end when it is over.
function startJob(doing, total) {
	const el = document.createElement('div');
	el.className = 'job';
	el.innerHTML = '<span></span><button type="button" class="link-btn">Cancel</button><progress></progress>';
	const bar = el.querySelector('progress');
	bar.max = total;
	bar.setAttribute('aria-label', doing);
	const job = {
		stopped: false,
		update(done) {
			// The page may have been drawn anew meanwhile.
			if (!el.isConnected) document.querySelector('.header')?.after(el);
			if (!job.stopped) el.querySelector('span').textContent = `${doing} ${count(done)} of ${count(total)}`;
			bar.value = done;
		},
		end() { el.remove(); },
	};
	el.querySelector('button').onclick = e => {
		job.stopped = true;
		e.target.disabled = true;
		el.querySelector('span').textContent = 'Stopping…';
	};
	job.update(0);
	return job;
}

/* Numbers and dates, written the same everywhere */

function count(n) {
	return Number(n).toLocaleString('en-US');
}

function plural(n, word) {
	return `${count(n)} ${word}${n === 1 ? '' : 's'}`;
}

// Decimal units like Cloudflare's dashboard and the billing: 1 GB = 1,000,000,000 bytes.
function formatBytes(bytes, digits = 1) {
	if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(digits)} GB`;
	if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
	return `${Math.ceil(bytes / 1e3)} kB`;
}

// "21 November", with the year when it is another one. Takes a time in ms, or a day ("2026-11-21").
function dayText(when) {
	const date = typeof when === 'string' ? new Date(`${when}T12:00:00`) : new Date(when);
	if (Number.isNaN(date.getTime())) return String(when);
	const year = date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
	return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...year });
}

// "21 Nov 2026 · 14:05"
function momentText(ms) {
	const date = new Date(ms);
	return `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}

// "just now", "5 min ago", "3 h ago", and the date from the second day on. As HTML, with the exact time as title.
function timeAgo(ms) {
	const min = Math.floor((Date.now() - ms) / 60000);
	const text = min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 24 * 60 ? `${Math.floor(min / 60)} h ago` : dayText(ms);
	return `<time title="${momentText(ms)}">${text}</time>`;
}
