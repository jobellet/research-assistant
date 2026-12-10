// Google sign-in for editing the Doc with the Docs API (OAuth implicit flow in a Chrome window).
// The token stays in this browser's session storage; it is never sent to the research-assistant server.
const SCOPE = "https://www.googleapis.com/auth/documents";

export function redirectUri() {
  return chrome.identity.getRedirectURL();          // https://<extension id>.chromiumapp.org/
}

async function authorize(clientId, interactive, loginHint) {
  const params = new URLSearchParams({ client_id: clientId, response_type: "token", redirect_uri: redirectUri(),
    scope: SCOPE, include_granted_scopes: "true" });
  if (!interactive) params.set("prompt", "none");
  if (loginHint) params.set("login_hint", loginHint);
  const url = await chrome.identity.launchWebAuthFlow({
    url: "https://accounts.google.com/o/oauth2/v2/auth?" + params, interactive });
  const frag = new URLSearchParams(String(url).split("#")[1] || "");
  if (frag.get("error")) throw new Error(frag.get("error"));
  const token = frag.get("access_token");
  if (!token) throw new Error("Google did not return a token.");
  const exp = Date.now() + (Number(frag.get("expires_in")) || 3600) * 1000 - 60000;
  await chrome.storage.session.set({ google: { token, exp, clientId } });
  return token;
}

/** A valid access token: cached, then silent sign-in, then the Google sign-in window. */
export async function googleToken(clientId, { interactive = true } = {}) {
  if (!clientId) throw new Error("Set your Google OAuth client ID in ⚙ Settings to let the extension edit the Doc.");
  const { google } = await chrome.storage.session.get("google");
  if (google && google.clientId === clientId && google.exp > Date.now()) return google.token;
  try { return await authorize(clientId, false); } catch (e) { if (!interactive) throw e; }
  return authorize(clientId, true);
}

export async function forgetGoogleToken() {
  await chrome.storage.session.remove("google");
}

async function docsFetch(token, url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty */ }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || `Google Docs answered ${res.status}.`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function getDocument(token, docId) {
  return docsFetch(token, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}?includeTabsContent=true`);
}

/** Apply requests only if nobody changed the Doc since it was read (else Google refuses: re-plan). */
export function batchUpdate(token, docId, requests, revisionId) {
  return docsFetch(token, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}:batchUpdate`, {
    method: "POST", body: JSON.stringify({ requests, writeControl: { requiredRevisionId: revisionId } }) });
}
