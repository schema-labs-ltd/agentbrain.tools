import { fingerprint } from "./assets.js";
import type { ClerkAuth } from "./clerk.js";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** What a page needs to show Clerk's sign-in. */
export interface ClerkPage {
  publishableKey: string;
  scriptUrl: string;
  uiScriptUrl: string;
  frontendApi: string;
}

export function clerkPage(clerk: ClerkAuth): ClerkPage {
  return { publishableKey: clerk.publishableKey, scriptUrl: clerk.scriptUrl, uiScriptUrl: clerk.uiScriptUrl, frontendApi: clerk.frontendApi };
}

/** Content-Security-Policy for a page that runs Clerk's browser SDK (per Clerk's CSP guidance). */
export function clerkCsp(frontendApi: string, extra = ""): string {
  const fapi = `https://${frontendApi}`;
  return [
    "default-src 'none'",
    // challenges.cloudflare.com serves Clerk's bot protection (Turnstile) on the sign-in widget.
    `script-src 'self' ${fapi} https://challenges.cloudflare.com https://cdn.protect.clerk.com https://*.protect.clerk.com`,
    `connect-src 'self' ${fapi} https://cdn.protect.clerk.com https://*.protect.clerk.com:*`,
    "img-src 'self' https://img.clerk.com https: data:",
    "style-src 'unsafe-inline'",
    "frame-src https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    ...(extra ? [extra] : []),
  ].join("; ");
}

/** The script tags that load Clerk and the small sign-in helper below. */
export function clerkScripts(page: ClerkPage, opts: { mode: "login" | "consent"; form: string; signOut?: boolean }): string {
  return `<link rel="preconnect" href="https://${esc(page.frontendApi)}" crossorigin>
<div id="clerk-signin" data-mode="${opts.mode}" data-form="${esc(opts.form)}"${opts.signOut ? ' data-sign-out="1"' : ""} hidden></div>
<script id="clerk-ui-script" async crossorigin="anonymous" src="${esc(page.uiScriptUrl)}"></script>
<script id="clerk-script" async crossorigin="anonymous" data-clerk-publishable-key="${esc(page.publishableKey)}" src="${esc(page.scriptUrl)}"></script>
<script src="${CLERK_SIGNIN_URL}" defer></script>`;
}

/**
 * Browser helper served at /assets/clerk-signin.js. It shows Clerk's sign-in, then
 * posts a fresh Clerk session token with the page's form so the server can check it.
 * Login pages submit straight away; the consent page waits for Allow.
 */
export const CLERK_SIGNIN_JS = `(() => {
  const cfg = document.getElementById("clerk-signin");
  if (!cfg) return;
  const form = document.getElementById(cfg.dataset.form);
  const mount = document.getElementById("clerk-mount");
  const status = document.getElementById("clerk-status");
  const who = document.getElementById("clerk-who");
  const approvals = Array.from(form.querySelectorAll('button[name="decision"]:not([value="deny"])'));
  const other = document.getElementById("clerk-other");
  const tokenInput = form.querySelector('input[name="clerk_token"]');
  const script = document.getElementById("clerk-script");
  const uiScript = document.getElementById("clerk-ui-script");
  let busy = false;
  let denied = false;
  const show = (msg) => { status.textContent = msg; status.hidden = false; };
  const waitFor = (el, get) => new Promise((resolve, reject) => {
    if (get()) return resolve(get());
    el.addEventListener("load", () => (get() ? resolve(get()) : reject(new Error("missing after load"))));
    el.addEventListener("error", () => reject(new Error("load failed")));
  });
  const loaded = () => Promise.all([
    waitFor(script, () => window.Clerk),
    waitFor(uiScript, () => window.__internal_ClerkUICtor),
  ]);
  const submit = async (clerk, decision) => {
    if (busy || denied) return;
    busy = true;
    const choices = form.querySelectorAll('input[name="grant"]:not(:checked)');
    for (const choice of choices) choice.disabled = true;
    for (const button of approvals) button.disabled = true;
    if (other) other.disabled = true;
    try {
      const token = await clerk.session.getToken();
      if (denied) return;
      if (!token) throw new Error("missing session");
      tokenInput.value = token;
      if (decision) {
        // form.submit() omits the submitter. Copy the actual button value only
        // once the session is ready, so a retry cannot add a second decision.
        const hidden = document.createElement("input");
        hidden.type = "hidden"; hidden.name = "decision"; hidden.value = decision;
        form.appendChild(hidden);
      }
      form.submit();
    } catch (e) {
      busy = false;
      for (const choice of choices) choice.disabled = false;
      for (const button of approvals) button.disabled = false;
      if (other) other.disabled = false;
      show(decision ? "Could not finish signing in. Try again." : "Could not finish signing in. Reload the page and try again.");
    }
  };
  const signedIn = (clerk) => {
    mount.hidden = true;
    if (who) {
      who.textContent = (clerk.user.primaryEmailAddress && clerk.user.primaryEmailAddress.emailAddress) || "your account";
      who.parentElement.hidden = false;
    }
    for (const button of approvals) button.disabled = false;
    if (cfg.dataset.mode === "login") submit(clerk);
  };
  form.addEventListener("submit", (e) => {
    const decision = e.submitter && e.submitter.value;
    if (decision === "deny") { denied = true; return; }
    e.preventDefault();
    if (cfg.dataset.mode === "consent" && !approvals.includes(e.submitter)) return;
    if (!window.Clerk || !window.Clerk.session) return show("Sign in first.");
    submit(window.Clerk, decision);
  });
  if (other) other.addEventListener("click", async () => {
    if (window.Clerk) await window.Clerk.signOut();
    location.reload();
  });
  loaded().then(async ([clerk, ClerkUI]) => {
    await clerk.load({ ui: { ClerkUI } });
    if (cfg.dataset.signOut === "1" && clerk.user) await clerk.signOut();
    if (clerk.user && clerk.session) return signedIn(clerk);
    let done = false;
    clerk.addListener((state) => {
      if (!done && state.user && state.session) { done = true; signedIn(clerk); }
    });
    clerk.mountSignIn(mount, {
      forceRedirectUrl: location.href,
      signUpForceRedirectUrl: location.href,
      // Fit inside the page's own card, down to phone widths.
      appearance: { elements: { rootBox: { width: "100%" }, cardBox: { width: "100%", maxWidth: "100%", boxShadow: "none", border: "1px solid rgba(0,0,0,0.08)" } } },
    });
  }).catch((e) => { console.error("Agent Brain sign-in", e); show("Sign-in could not load. Check your connection and reload the page."); });
})();
`;

/** Versioned URL of the helper above. A new release gets a new URL, so browsers may keep it for a year. */
export const CLERK_SIGNIN_URL = `/assets/clerk-signin.js?v=${fingerprint(CLERK_SIGNIN_JS)}`;
