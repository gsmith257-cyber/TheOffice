// The console's browser code: the owner-minute clock, and the owner's signing key, which lives in IndexedDB as a
// non-extractable Ed25519 key, so a page can ask it to sign but never read it back.
"use strict";

const DB = "office-console";
const STORE = "keys";

function idb() {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open(DB, 1);
		open.onupgradeneeded = () => open.result.createObjectStore(STORE);
		open.onsuccess = () => resolve(open.result);
		open.onerror = () => reject(open.error);
	});
}
async function store(mode, run) {
	const db = await idb();
	return new Promise((resolve, reject) => {
		const req = run(db.transaction(STORE, mode).objectStore(STORE));
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}
const getKey = () => store("readonly", (s) => s.get("owner"));
const putKey = (k) => store("readwrite", (s) => s.put(k, "owner"));
const dropKey = () => store("readwrite", (s) => s.delete("owner"));
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

function clock() {
	const t = document.querySelector(".timer[data-started]");
	if (!t) return;
	const started = Date.parse(t.dataset.started);
	const out = t.querySelector("output");
	const tick = () => {
		const s = Math.max(0, Math.floor((Date.now() - started) / 1000));
		out.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
	};
	tick();
	setInterval(tick, 1000);
}

async function keyPage() {
	const status = document.querySelector("[data-key-status]");
	if (!status) return;
	const show = async () => {
		status.textContent = (await getKey()) ? "A signing key is stored in this browser." : "No signing key in this browser. Store the owner key to sign.";
	};
	await show();
	document.querySelector("[data-import-key]").addEventListener("submit", async (e) => {
		e.preventDefault();
		const field = e.target.elements.pkcs8;
		try {
			const bytes = Uint8Array.from(atob(field.value.trim()), (c) => c.charCodeAt(0));
			await putKey(await crypto.subtle.importKey("pkcs8", bytes, { name: "Ed25519" }, false, ["sign"]));
			field.value = "";
			await show();
		} catch {
			status.textContent = "That is not an Ed25519 private key in PKCS #8. Nothing was stored.";
		}
	});
	document.querySelector("[data-forget-key]").addEventListener("click", async () => {
		await dropKey();
		await show();
	});
}

function signForms() {
	for (const f of document.querySelectorAll("form[data-sign]")) {
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			const status = f.querySelector(".signer-status");
			const key = await getKey();
			if (!key) {
				status.innerHTML = 'No signing key in this browser. <a href="/key">Store the owner key</a> first.';
				return;
			}
			const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(f.elements.body.value));
			f.elements.signature.value = b64(sig);
			status.textContent = "Signed. Submitting…";
			f.submit();
		});
	}
}

document.addEventListener("DOMContentLoaded", () => {
	clock();
	keyPage();
	signForms();
});
