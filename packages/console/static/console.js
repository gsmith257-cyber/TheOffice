// The console's browser code: the owner-minute clock on each batch item, and the owner's passkey, which signs a
// document's digest inside the owner's authenticator. No key material passes through this page.
import { clocks } from "./timer.js";

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

// Each item's clock runs while its <details> is open, the tab is visible and the owner was active in the last minute.
function batch() {
	const items = [...document.querySelectorAll("li[data-exception]")];
	if (!items.length) return;
	const all = clocks(sessionStorage);
	const openItem = () => items.find((li) => li.querySelector("details").open);
	const show = (li) => {
		const s = all.of(li.dataset.exception).seconds;
		li.querySelector(".timer output").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
		li.querySelector('input[name="active_seconds"]').value = String(s);
	};
	const input = () => {
		const li = openItem();
		if (li) all.of(li.dataset.exception).input(Date.now());
	};
	for (const e of ["pointermove", "pointerdown", "keydown", "scroll", "wheel", "touchstart"]) addEventListener(e, input, { passive: true });
	for (const li of items) {
		const d = li.querySelector("details");
		d.addEventListener("toggle", () => {
			if (!d.open) return;
			// One item at a time: opening one closes the others, so only its clock runs.
			for (const other of items) if (other !== li) other.querySelector("details").open = false;
			all.of(li.dataset.exception).input(Date.now());
		});
		li.querySelector("form").addEventListener("submit", () => {
			show(li);
			all.clear(li.dataset.exception);
		});
		show(li);
	}
	setInterval(() => {
		const t = Date.now();
		const open = openItem();
		for (const li of items) {
			all.of(li.dataset.exception).tick(t, li === open && document.visibilityState === "visible");
			all.save(li.dataset.exception);
			show(li);
		}
	}, 1000);
}

// An enrolled passkey signs the form's body: the challenge is the SHA-256 of exactly that text. Then the form posts the
// body and the assertion.
async function sign(f, status) {
	try {
		const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(f.elements.body.value));
		status.textContent = "Confirm with your passkey…";
		const allowCredentials = f.dataset.credentials.split(" ").map((id) => ({ type: "public-key", id: fromB64url(id) }));
		const cred = await navigator.credentials.get({ publicKey: { challenge, rpId: f.dataset.rpId, allowCredentials, userVerification: "required", timeout: 120_000 } });
		const r = cred.response;
		f.elements.signature.value = `webauthn.${[r.authenticatorData, r.clientDataJSON, r.signature].map(b64url).join(".")}`;
		status.textContent = "Signed. Submitting…";
		f.submit();
	} catch (err) {
		status.textContent = `The passkey did not sign: ${err.name ?? err}. Nothing was submitted.`;
	}
}

function signForms() {
	for (const f of document.querySelectorAll("form[data-sign]"))
		f.addEventListener("submit", (e) => {
			e.preventDefault();
			sign(f, f.querySelector(".signer-status"));
		});
}

function enroll() {
	const f = document.querySelector("form[data-enroll]");
	if (!f) return;
	f.addEventListener("submit", async (e) => {
		e.preventDefault();
		const status = f.querySelector(".signer-status");
		try {
			const cred = await navigator.credentials.create({
				publicKey: {
					rp: { id: f.dataset.rpId, name: "TheOffice console" },
					user: { id: crypto.getRandomValues(new Uint8Array(16)), name: f.dataset.owner, displayName: f.dataset.owner },
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					pubKeyCredParams: [
						{ type: "public-key", alg: -7 },
						{ type: "public-key", alg: -8 },
					],
					authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
					attestation: "none",
					timeout: 120_000,
				},
			});
			// The record's canonical JSON: its keys in order, each value a string.
			const record = JSON.stringify({ credential_id: b64url(cred.rawId), entity: f.dataset.entity, origin: location.origin, public_key: btoa(String.fromCharCode(...new Uint8Array(cred.response.getPublicKey()))), rp_id: f.dataset.rpId });
			status.textContent = "Passkey created.";
			const signed = document.querySelector("form[data-enroll-sign]");
			if (signed) {
				signed.elements.body.value = record;
				return sign(signed, status);
			}
			const box = document.querySelector("[data-record]");
			box.querySelector("[data-passkey-record]").textContent = record;
			box.hidden = false;
		} catch (err) {
			status.textContent = `No passkey was created: ${err.name ?? err}.`;
		}
	});
}

batch();
signForms();
enroll();
