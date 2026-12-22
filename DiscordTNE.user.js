// ==UserScript==
// @name         Discord TNE (Tenor 'n' Emotes)
// @namespace    https://github.com/DrScarab/discord-TNE
// @version      3.0.1
// @description  Tenor GIF search plus your servers' custom emojis and stickers inside web Discord's expression picker.
// @author       DrScarab
// @license      LicenseRef-MITNC-1.0
// @homepageURL  https://github.com/DrScarab/discord-TNE
// @supportURL   https://github.com/DrScarab/discord-TNE/issues
// @updateURL    https://raw.githubusercontent.com/DrScarab/discord-TNE/main/DiscordTNE.user.js
// @downloadURL  https://raw.githubusercontent.com/DrScarab/discord-TNE/main/DiscordTNE.user.js
// @match        https://discord.com/*
// @match        https://ptb.discord.com/*
// @match        https://canary.discord.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_setClipboard
// @connect      api.tenor.com
// @connect      tenor.com
// @connect      media.tenor.com
// ==/UserScript==

/*
 * Discord TNE (Tenor 'n' Emotes)
 * --------------------------------
 * A Tampermonkey userscript for the regular web Discord client.
 * Based on Bring Back Tenor by TheRealShieri:
 *   https://github.com/TheRealShieri/BringBackTenor
 *
 * - Adds a "Tenor" tab (GIF search) and an "Emotes" tab (all of your servers'
 *   custom emojis and stickers, grouped by server) next to Discord's native
 *   GIFs / Stickers / Emoji tabs.
 * - Tenor's public API is officially discontinued, but api.tenor.com/v1 still
 *   answers. The script uses it and, if the key ever dies, reads tenor.com's
 *   own embedded API key. Last resort: parse tenor.com's server-rendered JSON.
 * - Discord's CSP blocks page fetch() to Tenor, so requests go through
 *   GM_xmlhttpRequest. Discord's CSP explicitly allows media.tenor.com for
 *   <img>/<video>, so we rewrite old media1/c.tenor.com URLs to media.tenor.com.
 * - Clicking a Tenor GIF sends it through Discord's API (using the existing web
 *   session) or, if that is unavailable, pastes the link into the composer.
 * - Clicking an emote inserts its CDN URL into the composer; Shift-click sends.
 */

(function () {
    "use strict";

    const TAG = "[Discord TNE]";
    const log = (...a) => console.log("%c" + TAG, "color:#5865f2;font-weight:700", ...a);
    const warn = (...a) => console.warn(TAG, ...a);

    const TENOR_BASE = "https://api.tenor.com/v1";
    // Key shipped by Tenor in their GBoard client. Used by Vencord's Tenor provider.
    const GBOARD_KEY = "3Z0688EVWYKH";
    const MEDIA_FILTER = [
        "webm", "tinywebm", "mp4", "tinymp4",
        "gif", "mediumgif", "tinygif", "nanogif",
        "webp", "tinywebp",
        "gifpreview", "tinygifpreview", "nanogifpreview"
    ].join(",");
    const MAX_SEND_SIZE = 8 * 1024 * 1024;
    const SETTINGS_KEY = "bbt.settings.v2";
    const SITE_KEY_CACHE = "bbt.siteKey";
    const STYLE_ID = "bbt-styles";

    const DEFAULT_SETTINGS = {
        autoSend: true,
        useApi: true,
        apiKey: "",
        contentFilter: "low",
    };

    function loadSettings() {
        try {
            const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
            return Object.assign({}, DEFAULT_SETTINGS, raw || {});
        } catch {
            return Object.assign({}, DEFAULT_SETTINGS);
        }
    }

    function saveSettings() {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        } catch { /* ignore */ }
    }

    const settings = loadSettings();

    // ═══════════════════════════════════════════════════════════════════════
    // HTTP (GM bypasses Discord's CSP / CORS)
    // ═══════════════════════════════════════════════════════════════════════

    function httpError(status, body) {
        const err = new Error("HTTP " + status);
        err.status = status;
        err.body = body || "";
        return err;
    }

    function gmRequest(url, { method = "GET", headers = {}, timeout = 20000, data } = {}) {
        return new Promise((resolve, reject) => {
            const legacy = typeof GM_xmlhttpRequest !== "undefined" ? GM_xmlhttpRequest : null;
            const modern = (typeof GM !== "undefined" && GM && typeof GM.xmlHttpRequest === "function")
                ? GM.xmlHttpRequest.bind(GM)
                : null;

            const onLoad = (res) => {
                if (res.status >= 200 && res.status < 300) resolve(res.responseText);
                else reject(httpError(res.status, res.responseText));
            };
            const onError = () => reject(new Error("Network request failed"));
            const onTimeout = () => reject(new Error("Request timed out"));

            if (legacy) {
                try {
                    legacy({ method, url, headers, data, timeout, onload: onLoad, onerror: onError, ontimeout: onTimeout });
                    return;
                } catch (e) {
                    reject(e);
                    return;
                }
            }
            if (modern) {
                modern({ method, url, headers, data, timeout })
                    .then(onLoad)
                    .catch((e) => reject(e instanceof Error ? e : new Error(String(e))));
                return;
            }

            // Very unlikely on Tampermonkey, but keep a graceful fallback.
            fetch(url, { method, headers, credentials: "omit" })
                .then(async (res) => {
                    if (!res.ok) throw httpError(res.status, await res.text().catch(() => ""));
                    resolve(await res.text());
                })
                .catch(reject);
        });
    }

    function normalizeLocale() {
        return (navigator.language || "en-US").replace("-", "_");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // TENOR CLIENT
    // ═══════════════════════════════════════════════════════════════════════

    let activeKey = null;
    let siteKey = null;

    function apiUrl(path, key, params) {
        const url = new URL(TENOR_BASE + path);
        url.searchParams.set("key", key);
        url.searchParams.set("locale", normalizeLocale());
        url.searchParams.set("contentfilter", settings.contentFilter || "low");
        for (const [k, v] of Object.entries(params || {})) {
            if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
        }
        return url.toString();
    }

    async function requestWithKey(path, key, params) {
        const text = await gmRequest(apiUrl(path, key, params));
        return JSON.parse(text);
    }

    /**
     * Tenor's API is "discontinued", but keys from their own clients still work.
     * Try: user key -> last good key -> GBoard key -> key embedded in tenor.com.
     */
    async function tenorApi(path, params) {
        const candidates = [];
        const tried = new Set();
        const add = (k) => { if (k && !candidates.includes(k)) candidates.push(k); };

        add((settings.apiKey || "").trim());
        add(activeKey);
        add(GBOARD_KEY);

        let lastErr = null;
        const attempt = async (key) => {
            tried.add(key);
            try {
                const data = await requestWithKey(path, key, params);
                activeKey = key;
                return data;
            } catch (e) {
                lastErr = e;
                // Bad key? Try the next one. Anything else (429, network) is fatal.
                if (e.status !== 401 && e.status !== 403) throw e;
                return null;
            }
        };

        for (const key of candidates.slice()) {
            const data = await attempt(key);
            if (data) return data;
        }

        // All shipped keys failed: read the key tenor.com uses for itself.
        add(await getSiteKey());
        for (const key of candidates.slice()) {
            if (tried.has(key)) continue;
            const data = await attempt(key);
            if (data) return data;
        }
        throw lastErr || new Error("No usable Tenor API key");
    }

    async function getSiteKey() {
        if (siteKey) return siteKey;
        try {
            const cached = JSON.parse(localStorage.getItem(SITE_KEY_CACHE) || "null");
            if (cached && cached.key && Date.now() - cached.ts < 24 * 60 * 60 * 1000) {
                siteKey = cached.key;
                return siteKey;
            }
        } catch { /* ignore */ }

        try {
            const html = await gmRequest("https://tenor.com/");
            const m = html.match(/<script id="data" type="text\/x-cache"[^>]*>([\s\S]*?)<\/script>/);
            if (m) {
                const cfg = JSON.parse(atob(m[1].trim()));
                if (cfg && cfg.API_KEY) {
                    siteKey = cfg.API_KEY;
                    try {
                        localStorage.setItem(SITE_KEY_CACHE, JSON.stringify({ key: siteKey, ts: Date.now() }));
                    } catch { /* ignore */ }
                }
            }
        } catch (e) {
            warn("Could not read tenor.com's API key", e);
        }
        return siteKey;
    }

    function pickFormat(media, names) {
        if (!media) return null;
        for (const name of names) {
            const f = media[name];
            if (f && f.url) return f;
        }
        return null;
    }

    /**
     * Discord's CSP only allows media.tenor.com (not media1.tenor.com or c.tenor.com).
     * Old URLs use /m/<hash>/<file>; media.tenor.com serves the same file without /m/.
     */
    function cspUrl(url) {
        if (!url) return "";
        try {
            const u = new URL(url, location.href);
            if (/^(?:media\d*|c)\.tenor\.co(?:m)?$/i.test(u.hostname)) {
                u.hostname = "media.tenor.com";
                if (u.pathname.startsWith("/m/")) u.pathname = u.pathname.slice(2);
            }
            return u.toString();
        } catch {
            return url;
        }
    }

    function chooseSendUrl(media) {
        if (!media) return "";
        const preference = ["gif", "mediumgif", "webp", "tinymp4", "tinygif", "nanogif"];
        const candidates = [];
        for (const name of preference) {
            const f = media[name];
            if (f && f.url) candidates.push({ name, url: f.url, size: f.size || 0 });
        }
        if (!candidates.length) return "";
        const small = candidates.find((c) => !c.size || c.size <= MAX_SEND_SIZE);
        const chosen = small || candidates.slice().sort((a, b) => (a.size || 0) - (b.size || 0))[0];
        return chosen.url;
    }

    function buildGif(id, title, media, itemUrl) {
        const preview = pickFormat(media, ["tinymp4", "tinywebp", "tinygif", "nanogif", "webp", "gif", "mp4"]);
        const send = chooseSendUrl(media);
        if (!preview || !preview.url || !send) return null;

        const dims = (preview.dims && preview.dims.length === 2)
            ? preview.dims
            : (pickFormat(media, ["gif", "mediumgif", "webp"])?.dims || [0, 0]);

        return {
            id: String(id || send),
            title: title || "",
            itemUrl: itemUrl || "",
            preview: cspUrl(preview.url),
            previewIsVideo: /\.(mp4|webm)(?:\?|$)/i.test(preview.url),
            send: cspUrl(send),
            width: dims[0] || 0,
            height: dims[1] || 0,
        };
    }

    function normalizeV1(result) {
        if (!result) return null;
        const media = Object.assign({}, ...(result.media || []));
        return buildGif(
            result.id,
            result.content_description || result.h1_title || result.title || "",
            media,
            result.itemurl || result.url || ""
        );
    }

    function normalizeScraped(result) {
        if (!result || !result.media_formats) return null;
        return buildGif(
            result.id,
            result.content_description || result.title || result.h1_title || "",
            result.media_formats,
            result.itemurl || result.url || ""
        );
    }

    function parseStoreCache(html, query) {
        const out = { items: [], next: "" };
        const m = html.match(/<script id="store-cache" type="text\/x-cache"[^>]*>([\s\S]*?)<\/script>/);
        if (!m) return out;

        let store;
        try {
            store = JSON.parse(m[1]);
        } catch (e) {
            warn("Could not parse tenor.com store data", e);
            return out;
        }

        let results = null;
        if (query) {
            const searches = store && store.universal && store.universal.search;
            if (searches && typeof searches === "object") {
                const key = Object.keys(searches).find((k) => {
                    const entry = searches[k];
                    return entry && Array.isArray(entry.results) && entry.results.length;
                });
                if (key) results = searches[key].results;
            }
        }
        if (!results) {
            results = store && store.gifs && store.gifs.featured && store.gifs.featured.results;
        }

        if (!results) {
            const found = [];
            const walk = (node, depth) => {
                if (!node || typeof node !== "object" || depth > 8) return;
                if (Array.isArray(node)) {
                    for (const v of node) walk(v, depth + 1);
                    return;
                }
                if (Array.isArray(node.results) && node.results.some((x) => x && x.media_formats)) {
                    for (const x of node.results) if (x && x.media_formats) found.push(x);
                }
                for (const v of Object.values(node)) walk(v, depth + 1);
            };
            walk(store, 0);
            results = found;
        }

        const seen = new Set();
        for (const result of results || []) {
            const gif = normalizeScraped(result);
            if (gif && !seen.has(gif.id)) {
                seen.add(gif.id);
                out.items.push(gif);
            }
        }
        return out;
    }

    async function scrapeTenor(query) {
        const slug = query
            ? encodeURIComponent(query.trim().replace(/\s+/g, "-"))
            : "";
        const url = query ? `https://tenor.com/search/${slug}-gifs` : "https://tenor.com/";
        const html = await gmRequest(url);
        return parseStoreCache(html, query);
    }

    async function fetchGifs(query, pos) {
        const params = { limit: 50, media_filter: MEDIA_FILTER };
        if (query) params.q = query;
        if (pos) params.pos = pos;

        try {
            const data = await tenorApi(query ? "/search" : "/trending", params);
            return {
                items: (data.results || []).map(normalizeV1).filter(Boolean),
                next: data.next ? String(data.next) : "",
            };
        } catch (e) {
            warn("Tenor API failed, falling back to tenor.com HTML", e);
            return scrapeTenor(query);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SENDING
    // ═══════════════════════════════════════════════════════════════════════

    function getToken() {
        // 1. localStorage (web Discord stores it with surrounding quotes)
        try {
            const store = (typeof unsafeWindow !== "undefined" && unsafeWindow.localStorage)
                ? unsafeWindow.localStorage
                : window.localStorage;
            let token = store.getItem("token");
            if (token) {
                try { token = JSON.parse(token); } catch { /* not JSON */ }
                if (typeof token === "string") token = token.replace(/^"|"$/g, "");
                if (token && token.length > 20) return token;
            }
        } catch { /* ignore */ }

        // 2. Discord's webpack modules (also works in the desktop app)
        try {
            let modules = [];
            const wp = (typeof unsafeWindow !== "undefined" ? unsafeWindow : window).webpackChunkdiscord_app;
            if (!wp) return null;
            wp.push([["bbt-" + Date.now()], {}, (req) => {
                for (const id in req.c) {
                    try { modules.push(req.c[id]); } catch { /* ignore */ }
                }
            }]);
            wp.pop();

            const found = modules.find((m) => m && m.exports && m.exports.default && m.exports.default.getToken);
            if (found) {
                const token = found.exports.default.getToken();
                if (token) return token;
            }
        } catch (e) {
            warn("Token lookup via webpack failed", e);
        }
        return null;
    }

    function getChannelId() {
        const m = location.pathname.match(/^\/channels\/(?:@me|\d+)\/(\d+)/);
        return m ? m[1] : null;
    }

    function getReplyTarget(channelId) {
        let stores = null;
        try { stores = getDiscordStores(); } catch { /* ignore */ }
        if (!stores || !stores.pendingReplyStore) return null;

        let reply = null;
        try { reply = stores.pendingReplyStore.getPendingReply(channelId) || null; } catch { /* ignore */ }
        if (!reply) return null;

        let reference = null;
        try {
            const options = stores.messageActions?.getSendMessageOptionsForReply?.(reply);
            if (options && options.messageReference) reference = options.messageReference;
        } catch { /* ignore */ }

        if (!reference && reply.message && reply.message.id) {
            const message = reply.message;
            reference = { message_id: message.id, fail_if_not_exists: false };
            if (message.channel_id) reference.channel_id = message.channel_id;
            if (message.guild_id) reference.guild_id = message.guild_id;
        }
        if (!reference) return null;

        return {
            messageId: reply.message?.id || reference.message_id,
            messageReference: reference,
            allowedMentions: { replied_user: !!reply.shouldMention },
        };
    }

    function clearReplyViaUi() {
        const labelMatches = (btn) => {
            if (btn.closest("[data-bbt-panel]")) return false;
            const label = [
                btn.getAttribute("aria-label"),
                btn.getAttribute("title"),
                btn.textContent,
            ].filter(Boolean).join(" ").trim();
            return /(reply|antwort)/i.test(label) &&
                /(cancel|abbrechen|remove|entfernen|close|schließen|verwerfen|dismiss|löschen|delete|reset)/i.test(label);
        };

        // 1. Button explicitly labelled "Cancel reply" / "Antwort abbrechen" etc.
        for (const btn of document.querySelectorAll('button, [role="button"]')) {
            if (!isVisible(btn)) continue;
            if (labelMatches(btn)) {
                btn.click();
                return true;
            }
        }

        // 2. Find the reply bar by its text, then click its trailing button.
        for (const el of document.querySelectorAll("div, span")) {
            if (!isVisible(el)) continue;
            const text = (el.textContent || "").trim();
            if (!/^(Antworten auf|Replying to|Antwort auf)\b/i.test(text) || text.length > 120) continue;

            let node = el;
            for (let i = 0; i < 6 && node && node !== document.body; i++) {
                const rect = node.getBoundingClientRect();
                if (rect.height <= 90 && !node.querySelector('[role="textbox"], input, textarea')) {
                    const buttons = Array.from(node.querySelectorAll('button, [role="button"]'))
                        .filter((btn) => isVisible(btn) && !btn.closest("[data-bbt-panel]"));
                    if (buttons.length) {
                        buttons[buttons.length - 1].click();
                        return true;
                    }
                }
                node = node.parentElement;
            }
        }

        return false;
    }

    async function clearPendingReply(channelId, expectedMessageId) {
        let stores = null;
        try { stores = getDiscordStores(); } catch { /* ignore */ }

        const store = stores?.pendingReplyStore || null;
        const getPending = () => {
            try { return store?.getPendingReply?.(channelId) || null; } catch { return null; }
        };

        // Don't clear a different reply if the user changed it while sending.
        const current = getPending();
        if (current && expectedMessageId && current.message?.id !== expectedMessageId) return false;

        const candidates = [];
        const add = (dispatcher) => {
            if (dispatcher && typeof dispatcher.dispatch === "function" && !candidates.includes(dispatcher)) {
                candidates.push(dispatcher);
            }
        };
        if (stores) {
            add(stores.fluxDispatcher);
            for (const dispatcher of stores.fluxDispatchers || []) add(dispatcher);
        }

        for (const dispatcher of candidates) {
            try {
                const result = dispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
                if (result && typeof result.then === "function") await result;
            } catch { /* try the next candidate */ }
            await sleep(0);
            if (!getPending()) break;
        }

        // The store can be cleared while the reply bar UI lingers; click its X too.
        try { clearReplyViaUi(); } catch { /* ignore */ }

        const stillPending = !!getPending();
        if (stillPending) {
            warn("Could not clear the pending reply", { dispatchers: candidates.length });
        }
        return !stillPending;
    }

    async function sendViaApi(content) {
        const token = getToken();
        const channelId = getChannelId();
        if (!token || !channelId) return false;

        const headers = {
            "Content-Type": "application/json",
            "Authorization": token,
        };

        const body = { content, tts: false };
        const reply = getReplyTarget(channelId);
        if (reply) {
            body.message_reference = reply.messageReference;
            body.allowed_mentions = reply.allowedMentions;
        }

        const res = await fetch(`${location.origin}/api/v9/channels/${channelId}/messages`, {
            method: "POST",
            headers,
            credentials: "include",
            body: JSON.stringify(body),
        });

        if (res.ok) {
            if (reply) await clearPendingReply(channelId, reply.messageId);
            return true;
        }

        const errorBody = await res.text().catch(() => "");
        const err = httpError(res.status, errorBody);
        if (res.status === 401 || res.status === 403) {
            warn("Discord rejected the API send (token/permission)", res.status);
            return false;
        }
        throw err;
    }

    function findComposer() {
        const boxes = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"]'));
        return boxes.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        }) || null;
    }

    function htmlEscape(str) {
        return String(str)
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    function retryMediaUrl(url, attempt) {
        try {
            const u = new URL(url, location.href);
            u.searchParams.set("bbt_retry", String(attempt));
            return u.toString();
        } catch {
            return url + (url.includes("?") ? "&" : "?") + "bbt_retry=" + attempt;
        }
    }

    async function insertIntoComposer(text, autoSend) {
        const box = findComposer();
        if (!box) return false;

        box.focus();

        // Put the caret at the end, like a real paste would.
        try {
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(box);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
        } catch { /* ignore */ }

        // A trailing space helps Discord treat the URL as a finished token,
        // and the HTML/URI forms let its composer build the rich link/preview.
        const payload = text + " ";
        const dt = new DataTransfer();
        dt.setData("text/plain", payload);
        try { dt.setData("text/uri-list", text); } catch { /* ignore */ }
        try {
            dt.setData("text/html", `<a href="${htmlEscape(text)}">${htmlEscape(text)}</a>`);
        } catch { /* ignore */ }

        const beforeHTML = box.innerHTML;
        const paste = new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: dt,
        });
        if (!paste.clipboardData) {
            try { Object.defineProperty(paste, "clipboardData", { value: dt }); } catch { /* ignore */ }
        }
        box.dispatchEvent(paste);

        await sleep(150);

        const hasText = () => (box.textContent || "").replace(/\u00a0/g, " ").includes(text);
        const changed = box.innerHTML !== beforeHTML;

        if (!changed && !hasText()) {
            try { document.execCommand("insertText", false, payload); } catch { /* ignore */ }
            await sleep(80);
        }

        if (!changed && !hasText()) return false;
        if (!autoSend) return "inserted";

        const enter = new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
        });
        box.dispatchEvent(enter);
        await sleep(220);

        const cleared = () => {
            const current = findComposer();
            if (!current) return true;
            return !current.textContent.trim() && !current.querySelector("img, a");
        };

        if (!cleared()) {
            const form = box.closest("form");
            const sendBtn = form && form.querySelector('button[type="submit"], button[aria-label*="send" i]');
            if (sendBtn && !sendBtn.disabled) {
                sendBtn.click();
                await sleep(220);
            }
        }

        return cleared() ? "sent" : "inserted";
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function sendGif(gif, insertOnly, tile) {
        const url = gif.send;
        if (!url) {
            toast("No GIF URL for this result", "error");
            return;
        }

        if (!settings.autoSend) insertOnly = true;

        if (insertOnly) {
            const result = await insertIntoComposer(url, false);
            toast(result ? "GIF link inserted into the chat box" : "Could not find the chat box", result ? "success" : "error");
            return;
        }

        let sent = false;
        if (settings.useApi) {
            try {
                sent = await sendViaApi(url);
            } catch (e) {
                warn("API send failed", e);
            }
        }

        if (!sent) {
            try {
                const result = await insertIntoComposer(url, settings.autoSend);
                if (result === "sent") {
                    sent = true;
                } else if (result === "inserted") {
                    toast("GIF link inserted — press Enter to send", "info");
                    return;
                }
            } catch (e) {
                warn("Composer send failed", e);
            }
        }

        if (sent) {
            if (tile) {
                tile.classList.add("bbt-sent");
                setTimeout(() => tile.classList.remove("bbt-sent"), 900);
            }
            toast("GIF sent", "success");
            return;
        }

        try {
            if (typeof GM_setClipboard === "function") GM_setClipboard(url, "text");
            else await navigator.clipboard.writeText(url);
            toast("GIF link copied — press Ctrl+V in the chat box", "info");
        } catch {
            toast("Could not send or copy the GIF link", "error");
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // TOASTS
    // ═══════════════════════════════════════════════════════════════════════

    let toastHost = null;
    function toast(message, type = "info") {
        if (!toastHost || !toastHost.isConnected) {
            toastHost = document.createElement("div");
            toastHost.className = "bbt-toast-host";
            document.body.appendChild(toastHost);
        }
        const el = document.createElement("div");
        el.className = "bbt-toast bbt-toast--" + type;
        el.textContent = message;
        toastHost.appendChild(el);
        requestAnimationFrame(() => el.classList.add("bbt-toast--in"));
        setTimeout(() => {
            el.classList.remove("bbt-toast--in");
            setTimeout(() => el.remove(), 220);
        }, 2600);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // UI
    // ═══════════════════════════════════════════════════════════════════════

    const VIEW_KINDS = ["emotes", "tenor"];
    const VIEW_META = {
        emotes: { label: "Emotes", title: "Server emojis & stickers you can send as images" },
        tenor: { label: "Tenor", title: "Tenor GIF Search" },
    };

    const state = {
        root: null,
        mode: null,
        tabs: { emotes: null, tenor: null },
        headerButtons: { emotes: null, tenor: null },
        anchor: null,
        activeKind: null,
        floating: false,
        overlays: { emotes: null, tenor: null },
        views: { emotes: null, tenor: null },
        syncTimer: 0,
        styleEl: null,
    };

    function installStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = CSS;
        (document.head || document.documentElement).appendChild(style);
        state.styleEl = style;
    }

    function isVisible(el) {
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
    }

    function findExpressionTabs() {
        // Discord's expression picker uses a real role="tablist". This is much
        // more reliable than guessing the picker root from obfuscated classes.
        for (const list of document.querySelectorAll('[role="tablist"]')) {
            if (!isVisible(list)) continue;
            if (list.closest("[data-bbt-panel]")) continue;
            const info = findTabInfo(list);
            if (info) return info;
        }
        return null;
    }

    function pickerRootFromRow(row) {
        const rr = row.getBoundingClientRect();
        let node = row.parentElement;
        let sameWidthBest = null;
        let anyBest = null;
        while (node && node !== document.body) {
            const r = node.getBoundingClientRect();
            const tallEnough = r.height >= rr.height + 80 && r.height <= window.innerHeight * 0.98;
            if (tallEnough) {
                if (!anyBest) anyBest = node;
                if (r.width >= rr.width * 0.82 && r.width <= rr.width * 1.65) sameWidthBest = node;
            }
            node = node.parentElement;
        }
        return sameWidthBest || anyBest || row.parentElement || row;
    }

    function findPickerRoot(tabs) {
        // 1. Anchor on the GIF/Sticker/Emoji tab row itself.
        tabs = tabs || findExpressionTabs();
        if (tabs) {
            const root = pickerRootFromRow(tabs.row);
            if (root) return root;
        }

        // 2. The picker's search field and its container.
        const input = findSearchInput(document);
        if (input) {
            let node = input;
            let best = null;
            for (let i = 0; i < 9 && node; i++) {
                const r = node.getBoundingClientRect();
                if (r.width >= 280 && r.width <= 760 && r.height >= 280 && r.height <= 900) best = node;
                node = node.parentElement;
            }
            if (best) return best;
        }

        // 3. Last resort: Discord's historical "emojiPicker" class prefix.
        const byClass = Array.from(document.querySelectorAll('div[class*="emojiPicker"], div[class*="expressionPicker"]'))
            .filter(isVisible)
            .filter((el) => !el.closest("[data-bbt-panel]"))
            .filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width >= 260 && r.width <= 1000 && r.height >= 260;
            })
            .sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return rb.width * rb.height - ra.width * ra.height;
            });
        return byClass.length ? byClass[0] : null;
    }

    function findSearchInput(scope) {
        const inputs = Array.from(scope.querySelectorAll("input"));
        return inputs.find((input) => {
            if (!isVisible(input)) return false;
            if (input.closest("[data-bbt-panel]")) return false;
            const hay = (input.placeholder || "") + " " + (input.getAttribute("aria-label") || "");
            return /(search|find|suchen|rechercher|buscar)/i.test(hay) &&
                /(gif|klipy|tenor|giphy|sticker|emoji)/i.test(hay);
        }) || null;
    }

    function ownText(el) {
        let text = "";
        for (const node of el.childNodes) {
            if (node.nodeType === Node.TEXT_NODE) text += node.nodeValue;
        }
        return text.trim();
    }

    function findTabInfo(root) {
        const wanted = {
            gif: /^gifs?$/i,
            sticker: /^stickers?$/i,
            emoji: /^[eé]mojis?$/i,
        };
        const found = { gif: null, sticker: null, emoji: null };

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
                const text = ownText(node);
                if (!text || text.length > 12) return NodeFilter.FILTER_SKIP;
                if (!isVisible(node)) return NodeFilter.FILTER_SKIP;
                const r = node.getBoundingClientRect();
                if (r.width > 180 || r.height > 64) return NodeFilter.FILTER_SKIP;
                return (wanted.gif.test(text) || wanted.sticker.test(text) || wanted.emoji.test(text))
                    ? NodeFilter.FILTER_ACCEPT
                    : NodeFilter.FILTER_SKIP;
            },
        });

        const labels = [];
        let node;
        while ((node = walker.nextNode())) labels.push(node);
        if (!labels.length) return null;

        // Prefer the topmost row (the expression tabs live at the top).
        labels.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        for (const label of labels) {
            const text = ownText(label);
            const key = wanted.gif.test(text) ? "gif" : wanted.sticker.test(text) ? "sticker" : "emoji";
            if (!found[key]) found[key] = label;
        }
        if (!found.gif || !found.sticker || !found.emoji) return null;

        const clickable = (el) => el.closest('button, [role="button"], [role="tab"]') || el.parentElement;
        const gifEl = clickable(found.gif);
        const stickerEl = clickable(found.sticker);
        const emojiEl = clickable(found.emoji);

        let row = commonAncestor(gifEl, stickerEl, emojiEl);
        if (!row) return null;
        const rr = row.getBoundingClientRect();
        if (rr.height > 140 || rr.width > 760) {
            // Labels are nested in different wrappers; fall back to the emoji tab's row.
            row = emojiEl.parentElement;
        }
        if (!row) return null;

        return { gifEl, stickerEl, emojiEl, emojiLabel: ownText(found.emoji) || found.emoji.textContent.trim(), row };
    }

    function commonAncestor(a, b, c) {
        const chain = new Set();
        for (let n = a; n; n = n.parentElement) chain.add(n);
        for (let n = b; n; n = n.parentElement) {
            if (chain.has(n)) {
                for (let m = c; m; m = m.parentElement) if (m === n) return n;
            }
        }
        return null;
    }

    function findOwnLabelNode(root, text) {
        const re = new RegExp("^" + escapeRegExp(text) + "$", "i");
        let best = null;
        for (const el of root.querySelectorAll("*")) {
            if (re.test(ownText(el))) best = el;
        }
        if (!best && re.test(ownText(root))) best = root;
        return best;
    }

    function setOwnText(el, text) {
        for (const node of Array.from(el.childNodes)) {
            if (node.nodeType === Node.TEXT_NODE) node.remove();
        }
        el.appendChild(document.createTextNode(text));
    }

    function escapeRegExp(str) {
        return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function stripSelectedClasses(el) {
        for (const cls of Array.from(el.classList)) {
            if (/selected/i.test(cls) || /Active/.test(cls) || /^(active|active_)/i.test(cls)) el.classList.remove(cls);
        }
    }

    function childOf(node, ancestor) {
        let current = node;
        while (current && current.parentElement !== ancestor) current = current.parentElement;
        return current || node;
    }

    function makeBbtTab(info, kind) {
        const meta = VIEW_META[kind];
        // Clone the row's direct child so any wrapper/flex sizing is preserved.
        const source = childOf(info.emojiEl, info.row);
        const tab = source.cloneNode(true);
        for (const node of [tab, ...tab.querySelectorAll("[id]")]) node.removeAttribute("id");
        for (const node of [tab, ...tab.querySelectorAll("[aria-controls]")]) node.removeAttribute("aria-controls");
        tab.removeAttribute("aria-selected");
        tab.removeAttribute("data-list-item-id");
        tab.removeAttribute("tabindex");
        tab.removeAttribute("data-selected");
        tab.removeAttribute("data-active");
        tab.setAttribute("data-bbt-tab", "1");
        tab.setAttribute("data-bbt-kind", kind);
        tab.setAttribute("aria-label", meta.title);
        tab.setAttribute("title", meta.title);
        if (tab.tagName === "BUTTON") tab.setAttribute("type", "button");
        tab.classList.add("bbt-tab");
        for (const node of [tab, ...tab.querySelectorAll("*")]) stripSelectedClasses(node);
        for (const node of [tab, ...tab.querySelectorAll("[aria-selected]")]) node.removeAttribute("aria-selected");

        const label = findOwnLabelNode(tab, info.emojiLabel);
        if (label) setOwnText(label, meta.label);
        else tab.textContent = meta.label;

        tab.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
        }, true);
        tab.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleView(kind);
        }, true);

        tab.__bbtHandler = true;
        return tab;
    }

    function makeHeaderButtonParent(root) {
        const input = findSearchInput(root);
        if (!input) return null;
        const field = input.closest("div") || input;
        return field.parentElement || root;
    }

    function makeBbtHeaderButton(kind) {
        const meta = VIEW_META[kind];
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "bbt-header-btn";
        btn.dataset.bbtKind = kind;
        btn.textContent = meta.label;
        btn.title = meta.title;
        btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); }, true);
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleView(kind);
        }, true);
        btn.__bbtHandler = true;
        return btn;
    }

    function injectEntryPoint(root, tabs) {
        const info = tabs || findTabInfo(root);

        if (info) {
            const tabScope = info.row.closest('[role="tablist"]') || info.row;

            // Remove tabs that belong to a stale picker instance.
            for (const stray of document.querySelectorAll("[data-bbt-tab]")) {
                if (!tabScope.contains(stray)) stray.remove();
            }

            // Keep exactly one usable tab per kind.
            for (const kind of VIEW_KINDS) {
                const found = Array.from(tabScope.querySelectorAll(`[data-bbt-kind="${kind}"]`));
                for (let i = 1; i < found.length; i++) found[i].remove();
                let tab = found[0] || null;
                if (tab && !tab.__bbtHandler) { tab.remove(); tab = null; }
                state.tabs[kind] = tab;
            }
            // Drop tabs from older versions that have no kind marker.
            for (const stray of Array.from(tabScope.querySelectorAll("[data-bbt-tab]"))) {
                if (!stray.getAttribute("data-bbt-kind")) stray.remove();
            }

            // Insert missing tabs in order, right after the native Emoji tab.
            let anchor = childOf(info.emojiEl, info.row);
            for (const kind of VIEW_KINDS) {
                const existing = state.tabs[kind];
                if (existing && existing.isConnected) {
                    anchor = existing;
                    continue;
                }
                const tab = makeBbtTab(info, kind);
                anchor.insertAdjacentElement("afterend", tab);
                anchor = tab;
                state.tabs[kind] = tab;
                log("tab injected: " + kind);
            }

            for (const kind of VIEW_KINDS) {
                if (state.headerButtons[kind]) {
                    state.headerButtons[kind].remove();
                    state.headerButtons[kind] = null;
                }
            }

            state.mode = "tab";
            state.row = info.row;
            state.anchor = info.row;
            for (const kind of VIEW_KINDS) {
                state.tabs[kind]?.classList.toggle("bbt-tab--active", state.activeKind === kind);
            }
            return;
        }

        // No tab row: fall back to buttons next to the search field.
        for (const stray of document.querySelectorAll("[data-bbt-tab]")) stray.remove();
        for (const kind of VIEW_KINDS) state.tabs[kind] = null;

        const parent = makeHeaderButtonParent(root);
        if (!parent) return;

        for (const kind of VIEW_KINDS) {
            if (state.headerButtons[kind] && (!state.headerButtons[kind].isConnected || state.headerButtons[kind].parentElement !== parent)) {
                state.headerButtons[kind].remove();
                state.headerButtons[kind] = null;
            }
        }

        let anchor = state.headerButtons[VIEW_KINDS[0]] || state.headerButtons[VIEW_KINDS[1]] || null;
        for (const kind of VIEW_KINDS) {
            if (state.headerButtons[kind]?.isConnected) {
                anchor = state.headerButtons[kind];
                continue;
            }
            const btn = makeBbtHeaderButton(kind);
            if (anchor) anchor.insertAdjacentElement("afterend", btn);
            else parent.appendChild(btn);
            anchor = btn;
            state.headerButtons[kind] = btn;
            log("header button injected: " + kind);
        }

        state.mode = "header";
        state.anchor = parent;
        for (const kind of VIEW_KINDS) {
            state.headerButtons[kind]?.classList.toggle("bbt-header-btn--active", state.activeKind === kind);
        }
    }

    function sync() {
        state.syncTimer = 0;
        if (!document.body) return;

        const tabs = findExpressionTabs();
        const root = findPickerRoot(tabs);
        if (!root) {
            if (state.activeKind) deactivateView();
            state.root = null;
            state.mode = null;
            for (const kind of VIEW_KINDS) {
                state.tabs[kind] = null;
                state.headerButtons[kind] = null;
            }
            state.anchor = null;
            state.row = null;
            return;
        }

        if (state.root !== root) {
            state.root = root;
            // Keep tabs that survived a re-render; drop only stale or foreign ones.
            for (const kind of VIEW_KINDS) {
                const tab = state.tabs[kind];
                if (tab && (!tab.isConnected || !root.contains(tab))) {
                    tab.remove();
                    state.tabs[kind] = null;
                }
                if (state.headerButtons[kind] && !state.headerButtons[kind].isConnected) {
                    state.headerButtons[kind] = null;
                }
            }
            if (!VIEW_KINDS.some((kind) => state.tabs[kind]?.isConnected)) {
                state.row = null;
                state.anchor = null;
            }
        }

        const tabCount = document.querySelectorAll("[data-bbt-tab]").length;
        const allHeaderButtons = VIEW_KINDS.every((kind) => state.headerButtons[kind]?.isConnected);
        if (tabs || tabCount > VIEW_KINDS.length || !allHeaderButtons) {
            injectEntryPoint(root, tabs);
        }

        if (state.activeKind) {
            if (!state.anchor || !state.anchor.isConnected) {
                state.anchor = tabs ? tabs.row : null;
            }
            ensureOverlay(root);
            positionOverlay(root);
        }
    }

    function scheduleSync(delay) {
        if (state.syncTimer) return;
        const wait = delay || (state.root && state.root.isConnected ? 160 : 700);
        state.syncTimer = setTimeout(sync, wait);
    }

    // ── View ────────────────────────────────────────────────────────────────

    function toggleView(kind) {
        if (state.activeKind === kind) deactivateView();
        else activateView(kind);
    }

    function ensureView(kind) {
        if (!state.views[kind]) {
            state.views[kind] = kind === "tenor" ? createTenorView() : createEmotesView();
        }
        return state.views[kind];
    }

    function openFloating() {
        if (state.floating) return;
        if (state.activeKind) deactivateView();

        const view = ensureView("tenor");
        const isNew = !view.panel.isConnected;

        state.floating = true;
        view.panel.classList.add("bbt-panel--floating");
        for (const prop of ["top", "left", "right", "bottom", "width", "height"]) {
            view.panel.style.removeProperty(prop);
        }
        document.body.appendChild(view.panel);
        view.search.focus();
        if (isNew) runSearch("");
    }

    function closeFloating() {
        if (!state.floating) return;
        state.floating = false;
        const view = state.views.tenor;
        if (view) {
            view.panel.remove();
            view.panel.classList.remove("bbt-panel--floating");
            for (const prop of ["top", "left", "right", "bottom", "width", "height"]) {
                view.panel.style.removeProperty(prop);
            }
        }
    }

    function toggleFloating() {
        if (state.floating) closeFloating();
        else openFloating();
    }

    function closePanelView() {
        if (state.floating) closeFloating();
        else deactivateView();
    }

    function activateView(kind) {
        if (state.floating) closeFloating();
        if (!state.root) state.root = findPickerRoot();
        if (!state.root) return;

        state.activeKind = kind;
        for (const k of VIEW_KINDS) {
            if (k !== kind && state.overlays[k]) {
                state.overlays[k].remove();
                state.overlays[k] = null;
            }
            state.tabs[k]?.classList.toggle("bbt-tab--active", k === kind);
            state.headerButtons[k]?.classList.toggle("bbt-header-btn--active", k === kind);
        }

        const isNew = !state.views[kind];
        const view = ensureView(kind);
        ensureOverlay(state.root);
        positionOverlay(state.root);
        view.search.focus();
        if (isNew) {
            if (kind === "tenor") runSearch("");
            else loadEmotes(view);
        }

        // The picker is still animating/re-rendering right after opening.
        // Re-arm media loading once it has settled (and if React moved our panel).
        setTimeout(() => {
            if (state.activeKind !== kind) return;
            try { state.views[kind]?.rearmMedia?.(); } catch { /* ignore */ }
        }, 700);

        // Discord animates the picker; keep the overlay glued to it briefly.
        const until = Date.now() + 600;
        const tick = () => {
            if (state.activeKind !== kind || !state.root) return;
            positionOverlay(state.root);
            if (Date.now() < until) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    }

    function deactivateView() {
        state.activeKind = null;
        for (const kind of VIEW_KINDS) {
            state.tabs[kind]?.classList.remove("bbt-tab--active");
            state.headerButtons[kind]?.classList.remove("bbt-header-btn--active");
            if (state.overlays[kind]) {
                state.overlays[kind].remove();
                state.overlays[kind] = null;
            }
        }
    }

    function ensureOverlay(root) {
        const kind = state.activeKind;
        if (!kind) return;

        // The overlay is absolutely positioned inside the picker.
        if (getComputedStyle(root).position === "static") root.style.position = "relative";

        for (const k of VIEW_KINDS) {
            if (k !== kind && state.overlays[k]) {
                state.overlays[k].remove();
                state.overlays[k] = null;
            }
        }

        const view = ensureView(kind);
        const panel = view.panel;
        const wasDetached = !panel.isConnected || panel.parentElement !== root;
        state.overlays[kind] = panel;
        if (panel.parentElement !== root) root.appendChild(panel);
        if (wasDetached) {
            try { view.rearmMedia?.(); } catch { /* ignore */ }
        }
        positionOverlay(root);
    }

    function positionOverlay(root) {
        const kind = state.activeKind;
        const overlay = kind ? state.overlays[kind] : null;
        if (!overlay || !overlay.isConnected) return;

        const rr = root.getBoundingClientRect();
        const anchor = (state.anchor && state.anchor.isConnected) ? state.anchor : null;
        const ar = anchor ? anchor.getBoundingClientRect() : null;

        let top = 0;
        if (state.mode === "tab" && ar) {
            top = Math.max(0, Math.round(ar.bottom - rr.top - (root.clientTop || 0)));
        }
        overlay.style.top = top + "px";

        // Stay inside the picker's horizontal bounds, not the whole app.
        // Discord currently renders the picker as a wide layer with a narrow
        // tab row, so anchoring to the root alone makes the panel full width.
        if (ar && ar.width > 80) {
            overlay.style.left = Math.max(0, Math.round(ar.left - rr.left - (root.clientLeft || 0))) + "px";
            overlay.style.width = Math.round(ar.width) + "px";
        } else {
            overlay.style.left = "0px";
            overlay.style.width = Math.max(0, Math.round(rr.width)) + "px";
        }
        overlay.style.right = "auto";
    }

    function createTenorView() {
        const panel = document.createElement("div");
        panel.className = "bbt-panel";
        panel.setAttribute("data-bbt-panel", "1");
        panel.setAttribute("data-bbt-view", "tenor");
        panel.setAttribute("role", "region");
        panel.setAttribute("aria-label", "Tenor GIF search");

        panel.innerHTML = `
            <div class="bbt-toolbar">
                <div class="bbt-search-wrap">
                    <input type="text" class="bbt-search" placeholder="Search Tenor GIFs…"
                           autocomplete="off" spellcheck="false" />
                </div>
                <button type="button" class="bbt-icon-btn bbt-settings-btn" title="Tenor settings"
                        aria-label="Tenor settings">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                        <path fill="currentColor" d="M12 8.5A3.5 3.5 0 1 0 12 15.5A3.5 3.5 0 0 0 12 8.5Zm9.4 4.6v-2.2l-2.1-.5a7.2 7.2 0 0 0-.8-1.9l1.1-1.9-1.6-1.6-1.9 1.1a7.2 7.2 0 0 0-1.9-.8L13.7 3h-2.2l-.5 2.1a7.2 7.2 0 0 0-1.9.8L7.2 4.8 5.6 6.4l1.1 1.9a7.2 7.2 0 0 0-.8 1.9L3.8 10.9v2.2l2.1.5c.2.7.4 1.3.8 1.9l-1.1 1.9 1.6 1.6 1.9-1.1c.6.4 1.2.6 1.9.8l.5 2.1h2.2l.5-2.1c.7-.2 1.3-.4 1.9-.8l1.9 1.1 1.6-1.6-1.1-1.9c.4-.6.6-1.2.8-1.9l2.1-.5Z"/>
                    </svg>
                </button>
                <button type="button" class="bbt-icon-btn bbt-close-btn" title="Back to Discord's picker"
                        aria-label="Back to Discord's picker">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                        <path fill="currentColor" d="M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12l-4.89 4.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4Z"/>
                    </svg>
                </button>
            </div>
            <div class="bbt-body">
                <div class="bbt-content" role="list"></div>
                <div class="bbt-footer">
                    <span>Powered by Tenor</span>
                    <span class="bbt-hint">Click = send · Shift-click = insert</span>
                </div>
            </div>
            <div class="bbt-settings" hidden>
                <div class="bbt-settings-title">Tenor settings</div>
                <label class="bbt-check">
                    <input type="checkbox" class="bbt-auto-send" />
                    <span>Send immediately when I click a GIF</span>
                </label>
                <label class="bbt-check">
                    <input type="checkbox" class="bbt-use-api" />
                    <span>Send through Discord's API (fastest)</span>
                </label>
                <label class="bbt-field">
                    <span>Tenor API key <em>(optional)</em></span>
                    <input type="text" class="bbt-api-key" placeholder="Automatic" autocomplete="off" spellcheck="false" />
                </label>
                <div class="bbt-settings-actions">
                    <button type="button" class="bbt-btn bbt-reset">Reset</button>
                    <button type="button" class="bbt-btn bbt-btn-primary bbt-done">Done</button>
                </div>
            </div>
        `;

        const search = panel.querySelector(".bbt-search");
        const content = panel.querySelector(".bbt-content");
        const body = panel.querySelector(".bbt-body");
        const settingsPane = panel.querySelector(".bbt-settings");
        const autoSend = panel.querySelector(".bbt-auto-send");
        const useApi = panel.querySelector(".bbt-use-api");
        const apiKey = panel.querySelector(".bbt-api-key");
        const hint = panel.querySelector(".bbt-hint");
        const updateHint = () => {
            hint.textContent = settings.autoSend
                ? "Click = send · Shift-click = insert"
                : "Click = insert into chat";
        };

        autoSend.checked = !!settings.autoSend;
        useApi.checked = !!settings.useApi;
        apiKey.value = settings.apiKey || "";
        updateHint();

        // Keep clicks inside our panel from reaching Discord's outside-click handler.
        for (const evt of ["mousedown", "pointerdown", "click", "mouseup"]) {
            panel.addEventListener(evt, (e) => e.stopPropagation());
        }

        let debounce = 0;
        search.addEventListener("input", () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => runSearch(search.value.trim()), 400);
        });
        search.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
                clearTimeout(debounce);
                runSearch(search.value.trim());
            }
            if (e.key === "Escape") {
                search.blur();
            }
        });

        panel.querySelector(".bbt-settings-btn").addEventListener("click", () => {
            const show = settingsPane.hidden;
            settingsPane.hidden = !show;
            body.hidden = show;
        });
        panel.querySelector(".bbt-close-btn").addEventListener("click", () => closePanelView());
        autoSend.addEventListener("change", () => {
            settings.autoSend = autoSend.checked;
            saveSettings();
            updateHint();
        });
        useApi.addEventListener("change", () => {
            settings.useApi = useApi.checked;
            saveSettings();
        });
        apiKey.addEventListener("change", () => {
            settings.apiKey = apiKey.value.trim();
            activeKey = null;
            saveSettings();
        });
        panel.querySelector(".bbt-reset").addEventListener("click", () => {
            Object.assign(settings, DEFAULT_SETTINGS);
            saveSettings();
            autoSend.checked = settings.autoSend;
            useApi.checked = settings.useApi;
            apiKey.value = "";
            activeKey = null;
            updateHint();
            toast("Tenor settings reset", "info");
        });
        panel.querySelector(".bbt-done").addEventListener("click", () => {
            settingsPane.hidden = true;
            body.hidden = false;
        });

        const view = {
            panel,
            search,
            content,
            body,
            settingsPane,
            query: "",
            next: "",
            loading: false,
            reqId: 0,
            grid: null,
            io: null,
            items: [],
        };

        view.rearmMedia = () => {
            try { view.observer?.disconnect(); } catch { /* ignore */ }
            view.observer = null;
            if (!view.grid) return;

            const observer = getObserver(view);
            for (const video of view.content.querySelectorAll("video[data-src]")) {
                if (!video.getAttribute("src")) {
                    try { observer.observe(video); } catch { video.src = video.dataset.src; }
                } else if (video.error) {
                    video.dispatchEvent(new Event("error"));
                }
            }
            for (const img of view.content.querySelectorAll("img")) {
                if (img.complete && img.naturalWidth === 0) img.dispatchEvent(new Event("error"));
            }
        };

        content.addEventListener("scroll", () => {
            if (!view.next || view.loading) return;
            if (content.scrollTop + content.clientHeight >= content.scrollHeight - 320) {
                runSearch(view.query, true);
            }
        });

        return view;
    }

    // ── Server emojis & stickers ────────────────────────────────────────────

    let storeCache = null;

    /**
     * Finds Discord's own EmojiStore / StickersStore / GuildStore through
     * webpack. These contain every guild emoji and sticker the client knows
     * about, not just the tiles the picker happened to render.
     */
    function getDiscordStores() {
        if (storeCache) return storeCache;

        const W = (typeof unsafeWindow !== "undefined") ? unsafeWindow : window;
        const wp = W.webpackChunkdiscord_app;
        if (!wp) return null;

        const modules = [];
        try {
            wp.push([["bbt-stores-" + Date.now()], {}, (req) => {
                for (const id in req.c) {
                    try { modules.push(req.c[id]); } catch { /* ignore */ }
                }
            }]);
            wp.pop();
        } catch (e) {
            warn("Could not read Discord's webpack modules", e);
            return null;
        }

        const check = (obj, predicate) => {
            if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return false;
            try { return predicate(obj); } catch { return false; }
        };

        const find = (predicate) => {
            for (const mod of modules) {
                try {
                    const ex = mod && mod.exports;
                    if (!ex) continue;
                    if (check(ex, predicate)) return ex;
                    if (ex.default && check(ex.default, predicate)) return ex.default;
                    if (typeof ex === "object") {
                        for (const key of Object.keys(ex)) {
                            let value;
                            try { value = ex[key]; } catch { continue; }
                            if (check(value, predicate)) return value;
                        }
                    }
                } catch { /* ignore broken module */ }
            }
            return null;
        };

        const findAll = (predicate) => {
            const out = [];
            const add = (value) => {
                if (check(value, predicate) && !out.includes(value)) out.push(value);
            };
            for (const mod of modules) {
                try {
                    const ex = mod && mod.exports;
                    if (!ex) continue;
                    add(ex);
                    add(ex.default);
                    if (typeof ex === "object") {
                        for (const key of Object.keys(ex)) {
                            let value;
                            try { value = ex[key]; } catch { continue; }
                            add(value);
                        }
                    }
                } catch { /* ignore broken module */ }
            }
            return out;
        };

        let emojiStore = null;
        let stickerStore = null;
        let guildStore = null;
        let pendingReplyStore = null;
        let messageActions = null;
        let fluxDispatcher = null;
        let fluxDispatchers = [];

        // Preferred: Flux's own store registry. It has every registered store
        // even when the store module itself isn't a plain export.
        const flux = find((x) =>
            typeof x.connectStores === "function" &&
            x.Store &&
            typeof x.Store.getAll === "function"
        );
        if (flux) {
            let all = [];
            try { all = flux.Store.getAll() || []; } catch { /* ignore */ }
            if (!Array.isArray(all)) {
                try { all = all instanceof Map ? Array.from(all.values()) : Object.values(all); } catch { all = []; }
            }
            const byName = (name) => all.find((store) => {
                try { return typeof store.getName === "function" && store.getName() === name; } catch { return false; }
            });
            emojiStore = byName("EmojiStore") || null;
            stickerStore = byName("StickersStore") || null;
            guildStore = byName("GuildStore") || null;
            pendingReplyStore = byName("PendingReplyStore") || null;
        }

        emojiStore = emojiStore || find((x) =>
            typeof x.getCustomEmojiById === "function" &&
            typeof x.getGuilds === "function"
        ) || find((x) =>
            typeof x.getCustomEmojiById === "function" &&
            typeof x.getGuildEmoji === "function"
        );
        stickerStore = stickerStore || find((x) =>
            typeof x.getStickerById === "function" &&
            (typeof x.getAllGuildStickers === "function" || typeof x.getStickersByGuildId === "function")
        );
        guildStore = guildStore || find((x) =>
            typeof x.getGuild === "function" &&
            typeof x.getGuilds === "function" &&
            (typeof x.getGuildIds === "function" || typeof x.getGuildsArray === "function")
        );

        // Reply state + the Flux dispatcher used to clear it after we send
        // a message through the REST API ourselves.
        pendingReplyStore = pendingReplyStore || find((x) =>
            typeof x.getPendingReply === "function" &&
            typeof x.getState === "function"
        );
        messageActions = messageActions || find((x) =>
            typeof x.getSendMessageOptionsForReply === "function"
        );
        // Mirror Vencord's FluxDispatcher lookup: the dispatcher export always
        // exposes dispatch() and subscribe(). Keep every candidate in case a
        // different object matches first, and verify after dispatching.
        fluxDispatchers = findAll((x) =>
            typeof x.dispatch === "function" &&
            typeof x.subscribe === "function"
        );
        try {
            if (flux && flux.Dispatcher && typeof flux.Dispatcher.dispatch === "function") {
                if (!fluxDispatchers.includes(flux.Dispatcher)) fluxDispatchers.unshift(flux.Dispatcher);
            }
        } catch { /* ignore */ }
        fluxDispatcher = fluxDispatchers[0] || null;

        if (!emojiStore && !stickerStore && !pendingReplyStore && !fluxDispatcher) return null;

        const result = {
            emojiStore,
            stickerStore,
            guildStore,
            pendingReplyStore,
            messageActions,
            fluxDispatcher,
            fluxDispatchers,
        };
        // Cache only a complete result; otherwise retry on the next open.
        if (emojiStore && stickerStore) storeCache = result;
        log("Discord emoji/sticker stores found");
        return result;
    }

    function guildIconUrl(guild, guildId) {
        if (!guild || !guild.icon) return null;
        const ext = String(guild.icon).startsWith("a_") ? "gif" : "png";
        return `https://cdn.discordapp.com/icons/${guildId}/${guild.icon}.${ext}?size=32`;
    }

    function cleanGuildLabel(label) {
        return String(label || "")
            .replace(/,\s*\d*\s*(unread|ungelesen).*$/i, "")
            .trim();
    }

    function guildFromDom(guildId) {
        const item = document.querySelector(`[data-list-item-id="guildsnav___${guildId}"]`);
        if (item) {
            const img = item.querySelector("img");
            return {
                name: cleanGuildLabel(item.getAttribute("aria-label") || item.textContent) || null,
                icon: img ? img.src : null,
            };
        }

        // The guild icon URL contains the guild id; use it to find the sidebar name.
        const icon = document.querySelector(`img[src*="/icons/${guildId}/"]`);
        if (icon) {
            const container = icon.closest('[role="treeitem"], [data-list-item-id], li, div');
            return {
                name: cleanGuildLabel(container?.getAttribute("aria-label") || container?.textContent) || null,
                icon: icon.src,
            };
        }

        return { name: null, icon: null };
    }

    function collectServerEmotes() {
        const stores = getDiscordStores();
        if (!stores || (!stores.emojiStore && !stores.stickerStore)) return null;

        const { emojiStore, stickerStore, guildStore } = stores;

        let guildsById = {};
        let guildOrder = [];
        if (guildStore) {
            try {
                const guilds = guildStore.getGuilds() || {};
                guildsById = guilds instanceof Map ? Object.fromEntries(guilds) : guilds;
            } catch { /* ignore */ }
            try { guildOrder = guildStore.getGuildIds() || []; } catch { /* ignore */ }
        }

        const groups = new Map();
        const ensureGroup = (guildId) => {
            if (!guildId) return null;
            if (!groups.has(guildId)) {
                const guild = guildsById[guildId];
                const dom = (!guild || !guild.name || !guild.icon) ? guildFromDom(guildId) : { name: null, icon: null };
                groups.set(guildId, {
                    id: guildId,
                    name: (guild && guild.name) || dom.name || ("Server " + guildId),
                    icon: guildIconUrl(guild, guildId) || dom.icon,
                    emojis: [],
                    stickers: [],
                    lottie: 0,
                    seenEmojis: new Set(),
                    seenStickers: new Set(),
                });
            }
            return groups.get(guildId);
        };

        if (emojiStore) {
            const addEmoji = (guildId, emoji) => {
                if (!emoji || !emoji.id) return;
                const group = ensureGroup(guildId || emoji.guildId);
                if (!group || group.seenEmojis.has(emoji.id)) return;
                group.seenEmojis.add(emoji.id);

                const animated = !!emoji.animated;
                group.emojis.push({
                    kind: "emoji",
                    id: emoji.id,
                    name: emoji.name || emoji.originalName || "emoji",
                    guildId: group.id,
                    guildName: group.name,
                    animated,
                    preview: `https://cdn.discordapp.com/emojis/${emoji.id}.${animated ? "gif" : "webp"}?size=96&quality=lossless`,
                    sendUrl: `https://cdn.discordapp.com/emojis/${emoji.id}.${animated ? "gif" : "png"}`,
                });
            };

            let emojiGuilds = {};
            try { emojiGuilds = emojiStore.getGuilds() || {}; } catch { /* ignore */ }
            const entries = emojiGuilds instanceof Map ? emojiGuilds.entries() : Object.entries(emojiGuilds);
            for (const [guildId, data] of entries) {
                const list = (data && (data.emojis || data._emojis)) || [];
                for (const emoji of list) addEmoji(guildId, emoji);
            }

            // Some builds only expose the flat list.
            try {
                for (const emoji of emojiStore.getGuildEmoji?.(null) || []) addEmoji(emoji.guildId, emoji);
            } catch { /* ignore */ }
        }

        if (stickerStore) {
            const addSticker = (guildId, sticker) => {
                if (!sticker || !sticker.id) return;
                const group = ensureGroup(guildId || sticker.guild_id);
                if (!group || group.seenStickers.has(sticker.id)) return;
                group.seenStickers.add(sticker.id);

                const format = sticker.format_type;
                // 1 = PNG, 2 = APNG, 4 = GIF. 3 = Lottie (JSON asset only).
                if (format !== 1 && format !== 2 && format !== 4) {
                    group.lottie++;
                    return;
                }

                const ext = format === 4 ? "gif" : "png";
                group.stickers.push({
                    kind: "sticker",
                    id: sticker.id,
                    name: sticker.name || "sticker",
                    guildId: group.id,
                    guildName: group.name,
                    formatType: format,
                    preview: `https://media.discordapp.net/stickers/${sticker.id}.${ext}?size=160`,
                    sendUrl: `https://media.discordapp.net/stickers/${sticker.id}.${ext}`,
                });
            };

            let map = null;
            try { map = stickerStore.getAllGuildStickers?.(); } catch { /* ignore */ }
            if (map instanceof Map) {
                for (const [guildId, list] of map) for (const sticker of list || []) addSticker(guildId, sticker);
            } else if (map && typeof map === "object") {
                for (const [guildId, list] of Object.entries(map)) for (const sticker of list || []) addSticker(guildId, sticker);
            }

            const anyStickers = Array.from(groups.values()).some((group) => group.stickers.length || group.lottie);
            if (!anyStickers && typeof stickerStore.getStickersByGuildId === "function") {
                const ids = new Set([...Object.keys(guildsById), ...groups.keys()]);
                for (const guildId of ids) {
                    try {
                        for (const sticker of stickerStore.getStickersByGuildId(guildId) || []) addSticker(guildId, sticker);
                    } catch { /* ignore */ }
                }
            }
        }

        const orderIndex = new Map(guildOrder.map((id, index) => [id, index]));
        const groupsArray = Array.from(groups.values())
            .filter((group) => group.emojis.length || group.stickers.length || group.lottie)
            .map((group) => ({
                id: group.id,
                name: group.name,
                icon: group.icon,
                emojis: group.emojis,
                stickers: group.stickers,
                lottie: group.lottie,
            }))
            .sort((a, b) => {
                const ai = orderIndex.has(a.id) ? orderIndex.get(a.id) : Number.MAX_SAFE_INTEGER;
                const bi = orderIndex.has(b.id) ? orderIndex.get(b.id) : Number.MAX_SAFE_INTEGER;
                if (ai !== bi) return ai - bi;
                return a.name.localeCompare(b.name);
            });

        return {
            groups: groupsArray,
            totalEmojis: groupsArray.reduce((sum, group) => sum + group.emojis.length, 0),
            totalStickers: groupsArray.reduce((sum, group) => sum + group.stickers.length, 0),
            totalLottie: groupsArray.reduce((sum, group) => sum + group.lottie, 0),
        };
    }

    function defaultEmoteGuild(data) {
        const match = location.pathname.match(/^\/channels\/(\d+)/);
        const current = match ? match[1] : null;
        if (current && data.groups.some((group) => group.id === current)) return current;
        return data.groups[0]?.id || "all";
    }

    function createEmotesView() {
        const panel = document.createElement("div");
        panel.className = "bbt-panel";
        panel.setAttribute("data-bbt-panel", "1");
        panel.setAttribute("data-bbt-view", "emotes");
        panel.setAttribute("role", "region");
        panel.setAttribute("aria-label", "Server emojis and stickers");

        panel.innerHTML = `
            <div class="bbt-toolbar">
                <div class="bbt-search-wrap">
                    <input type="text" class="bbt-search bbt-emotes-search"
                           placeholder="Search your server emojis & stickers…"
                           autocomplete="off" spellcheck="false" />
                </div>
                <button type="button" class="bbt-icon-btn bbt-emotes-refresh" title="Reload from Discord"
                        aria-label="Reload from Discord">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                        <path fill="currentColor" d="M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7Z"/>
                    </svg>
                </button>
                <button type="button" class="bbt-icon-btn bbt-close-btn" title="Back to Discord's picker"
                        aria-label="Back to Discord's picker">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                        <path fill="currentColor" d="M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12l-4.89 4.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4Z"/>
                    </svg>
                </button>
            </div>
            <div class="bbt-servers" role="group" aria-label="Servers"></div>
            <div class="bbt-body">
                <div class="bbt-content bbt-emotes-content" role="list"></div>
                <div class="bbt-footer">
                    <span class="bbt-emotes-count">Loading…</span>
                    <span class="bbt-hint">Click = insert link · Shift-click = send</span>
                </div>
            </div>
        `;

        const search = panel.querySelector(".bbt-emotes-search");
        const content = panel.querySelector(".bbt-emotes-content");
        const servers = panel.querySelector(".bbt-servers");
        const count = panel.querySelector(".bbt-emotes-count");

        const view = {
            panel,
            search,
            content,
            servers,
            count,
            data: null,
            selected: null,
            loading: false,
        };

        for (const evt of ["mousedown", "pointerdown", "click", "mouseup"]) {
            panel.addEventListener(evt, (e) => e.stopPropagation());
        }

        let debounce = 0;
        search.addEventListener("input", () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => renderEmotes(view), 180);
        });
        search.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
                clearTimeout(debounce);
                renderEmotes(view);
            }
            if (e.key === "Escape") search.blur();
        });

        panel.querySelector(".bbt-emotes-refresh").addEventListener("click", () => loadEmotes(view, true));
        panel.querySelector(".bbt-close-btn").addEventListener("click", () => closePanelView());

        return view;
    }

    function updateEmoteServers(view) {
        view.servers.innerHTML = "";
        if (!view.data || !view.data.groups.length) return;

        const makeChip = (id, name, icon) => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "bbt-server";
            chip.dataset.guildId = id;
            chip.title = name;
            chip.setAttribute("aria-label", name);
            if (id === view.selected) chip.classList.add("bbt-server--active");

            if (icon) {
                const img = document.createElement("img");
                img.src = icon;
                img.alt = "";
                img.loading = "lazy";
                chip.appendChild(img);
            } else {
                const fallback = document.createElement("span");
                fallback.className = "bbt-server-initials";
                fallback.setAttribute("aria-hidden", "true");
                fallback.textContent = id === "all" ? "▦" : (name || "?").trim().charAt(0).toUpperCase();
                chip.appendChild(fallback);
            }

            const label = document.createElement("span");
            label.className = "bbt-server-name";
            label.textContent = name;
            chip.appendChild(label);

            chip.addEventListener("click", () => {
                view.selected = id;
                for (const node of view.servers.querySelectorAll(".bbt-server")) {
                    node.classList.toggle("bbt-server--active", node.dataset.guildId === id);
                }
                renderEmotes(view);
            });

            return chip;
        };

        if (view.data.groups.length > 1) {
            view.servers.appendChild(makeChip("all", "All servers", null));
        }
        for (const group of view.data.groups) {
            view.servers.appendChild(makeChip(group.id, group.name, group.icon));
        }
    }

    function makeEmoteItem(item) {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "bbt-emote bbt-emote--" + item.kind;
        const label = item.kind === "emoji" ? `:${item.name}:` : item.name;
        el.title = `${label} — ${item.guildName}\nClick to insert · Shift-click to send`;

        const img = document.createElement("img");
        img.loading = "lazy";
        img.decoding = "async";
        img.draggable = false;
        img.alt = item.name;
        img.src = item.preview;
        let triedFallback = false;
        img.addEventListener("error", () => {
            if (!triedFallback && item.sendUrl && img.src !== item.sendUrl) {
                triedFallback = true;
                img.src = item.sendUrl;
            } else {
                el.classList.add("bbt-emote--error");
            }
        });
        el.appendChild(img);

        if (item.animated || item.formatType === 4) {
            const badge = document.createElement("span");
            badge.className = "bbt-emote-badge";
            badge.textContent = "GIF";
            el.appendChild(badge);
        }

        el.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            useEmote(item, e.shiftKey, el);
        });

        return el;
    }

    function makeEmoteGrid(items, type) {
        const grid = document.createElement("div");
        grid.className = "bbt-emote-grid bbt-emote-grid--" + type;
        for (const item of items) grid.appendChild(makeEmoteItem(item));
        return grid;
    }

    function plural(n, word) {
        return `${n} ${word}${n === 1 ? "" : "s"}`;
    }

    function renderEmotes(view) {
        const content = view.content;
        if (!view.data) return;

        const query = view.search.value.trim().toLowerCase();
        const selected = view.selected;
        const groups = selected === "all"
            ? view.data.groups
            : view.data.groups.filter((group) => group.id === selected);
        const lottieShown = groups.reduce((sum, group) => sum + group.lottie, 0);

        content.innerHTML = "";
        let shownEmojis = 0;
        let shownStickers = 0;
        let rendered = 0;
        const MAX_RENDERED = 3000;
        const fragment = document.createDocumentFragment();

        for (const group of groups) {
            const serverMatches = !query || group.name.toLowerCase().includes(query);
            const emojis = serverMatches ? group.emojis : group.emojis.filter((item) => item.name.toLowerCase().includes(query));
            const stickers = serverMatches ? group.stickers : group.stickers.filter((item) => item.name.toLowerCase().includes(query));
            if (!emojis.length && !stickers.length) continue;

            if (groups.length > 1 || selected === "all") {
                const header = document.createElement("div");
                header.className = "bbt-server-header";
                if (group.icon) {
                    const icon = document.createElement("img");
                    icon.src = group.icon;
                    icon.alt = "";
                    icon.loading = "lazy";
                    header.appendChild(icon);
                } else {
                    const initials = document.createElement("span");
                    initials.className = "bbt-server-initials";
                    initials.setAttribute("aria-hidden", "true");
                    initials.textContent = group.name.trim().charAt(0).toUpperCase();
                    header.appendChild(initials);
                }
                const name = document.createElement("span");
                name.className = "bbt-server-header-name";
                name.textContent = group.name;
                header.appendChild(name);
                const meta = document.createElement("span");
                meta.className = "bbt-server-header-meta";
                const counts = [];
                if (emojis.length) counts.push(plural(emojis.length, "emoji"));
                if (stickers.length) counts.push(plural(stickers.length, "sticker"));
                meta.textContent = counts.join(" · ");
                header.appendChild(meta);
                fragment.appendChild(header);
            }

            if (emojis.length) {
                const slice = emojis.slice(0, Math.max(0, MAX_RENDERED - rendered));
                const label = document.createElement("div");
                label.className = "bbt-section-label";
                label.textContent = "Emojis";
                fragment.appendChild(label);
                fragment.appendChild(makeEmoteGrid(slice, "emoji"));
                shownEmojis += slice.length;
                rendered += slice.length;
            }

            if (stickers.length && rendered < MAX_RENDERED) {
                const slice = stickers.slice(0, Math.max(0, MAX_RENDERED - rendered));
                const label = document.createElement("div");
                label.className = "bbt-section-label";
                label.textContent = "Stickers";
                fragment.appendChild(label);
                fragment.appendChild(makeEmoteGrid(slice, "sticker"));
                shownStickers += slice.length;
                rendered += slice.length;
            }

            if (rendered >= MAX_RENDERED) break;
        }

        if (!rendered) {
            showEmpty(
                content,
                query ? "No matching emotes" : "No custom emojis or stickers found",
                query ? "Try a different name or select another server." : "You need to be in a server that has custom emotes.",
                () => loadEmotes(view, true)
            );
            view.count.textContent = "Nothing to show";
            return;
        }

        content.appendChild(fragment);

        const bits = [plural(shownEmojis, "emoji"), plural(shownStickers, "sticker")];
        if (lottieShown) bits.push(`${plural(lottieShown, "Lottie sticker")} hidden`);
        if (rendered >= MAX_RENDERED) bits.push("showing first " + MAX_RENDERED);
        view.count.textContent = bits.join(" · ");
    }

    async function loadEmotes(view, force) {
        if (view.loading) return;
        view.loading = true;
        showSkeleton(view.content);
        view.count.textContent = "Loading…";

        await sleep(0);

        try {
            if (force) storeCache = null;
            const data = collectServerEmotes();
            if (!data) {
                throw new Error("Discord's emoji stores are not available yet. Open the normal Emoji or Sticker picker once, then press reload.");
            }

            view.data = data;
            if (!view.selected || (view.selected !== "all" && !data.groups.some((group) => group.id === view.selected))) {
                view.selected = defaultEmoteGuild(data);
            }

            updateEmoteServers(view);
            renderEmotes(view);
        } catch (e) {
            warn("Could not scan server emotes", e);
            showEmpty(view.content, "Could not read your server emotes", e.message || "", () => loadEmotes(view, true));
            view.servers.innerHTML = "";
            view.count.textContent = "";
        } finally {
            view.loading = false;
        }
    }

    async function useEmote(item, sendNow, tile) {
        const url = item.sendUrl;
        if (!url) {
            toast("This emote has no image URL", "error");
            return;
        }

        if (!sendNow) {
            const ok = await insertIntoComposer(url, false);
            toast(ok ? `Inserted ${item.kind === "emoji" ? ":" + item.name + ":" : item.name}` : "Could not find the chat box", ok ? "success" : "error");
            return;
        }

        let sent = false;
        if (settings.useApi) {
            try {
                sent = await sendViaApi(url);
            } catch (e) {
                warn("API emote send failed", e);
            }
        }

        if (!sent) {
            try {
                const result = await insertIntoComposer(url, true);
                if (result === "sent") sent = true;
                else if (result === "inserted") {
                    toast("Link inserted — press Enter to send", "info");
                    return;
                }
            } catch (e) {
                warn("Composer emote send failed", e);
            }
        }

        if (sent) {
            if (tile) {
                tile.classList.add("bbt-emote--sent");
                setTimeout(() => tile.classList.remove("bbt-emote--sent"), 900);
            }
            toast(item.kind === "emoji" ? "Emoji sent" : "Sticker sent", "success");
            return;
        }

        try {
            if (typeof GM_setClipboard === "function") GM_setClipboard(url, "text");
            else await navigator.clipboard.writeText(url);
            toast("Emote link copied — press Ctrl+V in the chat box", "info");
        } catch {
            toast("Could not send or copy the emote link", "error");
        }
    }

    // ── Search / render ──────────────────────────────────────────────────────

    function showSkeleton(content) {
        content.innerHTML = `
            <div class="bbt-skeleton">
                ${Array.from({ length: 8 }, (_, i) => `<div class="bbt-skeleton-item" style="height:${[120, 90, 150, 110, 80, 140, 100, 130][i]}px"></div>`).join("")}
            </div>
        `;
    }

    function showEmpty(content, text, sub, onRetry) {
        content.innerHTML = `
            <div class="bbt-state">
                <svg width="42" height="42" viewBox="0 0 24 24" aria-hidden="true">
                    <path fill="currentColor" opacity=".3"
                          d="M11.5 3a8.5 8.5 0 0 1 5.7 14.78l4.76 4.76-1.42 1.42-4.76-4.76A8.5 8.5 0 1 1 11.5 3Zm0 2a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z"/>
                </svg>
                <span class="bbt-state-title"></span>
                <span class="bbt-state-sub"></span>
            </div>
        `;
        content.querySelector(".bbt-state-title").textContent = text;
        content.querySelector(".bbt-state-sub").textContent = sub || "";
        if (onRetry) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bbt-btn bbt-btn-primary bbt-retry";
            btn.textContent = "Try again";
            btn.addEventListener("click", onRetry);
            content.querySelector(".bbt-state").appendChild(btn);
        }
    }

    function getObserver(view) {
        if (view.observer) return view.observer;
        if (!("IntersectionObserver" in window)) {
            view.observer = { observe: (v) => { if (v.dataset.src) v.src = v.dataset.src; } };
            return view.observer;
        }
        view.observer = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const video = entry.target;
                if (video.dataset.src && !video.getAttribute("src")) {
                    video.src = video.dataset.src;
                    video.play().catch(() => {});
                }
                view.observer.unobserve(video);
            }
        }, { root: view.content, rootMargin: "300px 0px" });
        return view.observer;
    }

    function renderItem(view, gif, observer) {
        const item = document.createElement("div");
        item.className = "bbt-item";
        item.setAttribute("role", "listitem");
        if (gif.title) item.title = gif.title;
        item.dataset.id = gif.id;

        if (gif.previewIsVideo) {
            const video = document.createElement("video");
            video.muted = true;
            video.loop = true;
            video.playsInline = true;
            video.preload = "none";
            video.dataset.src = gif.preview;

            let attempts = 0;
            let retryTimer = 0;
            video.addEventListener("error", () => {
                if (!video.getAttribute("src")) return;
                if (attempts < 2) {
                    if (retryTimer) return;
                    attempts++;
                    const attempt = attempts;
                    retryTimer = setTimeout(() => {
                        retryTimer = 0;
                        item.classList.remove("bbt-item-error");
                        video.style.display = "";
                        video.src = retryMediaUrl(gif.preview, attempt);
                        try { video.load(); } catch { /* ignore */ }
                        video.play().catch(() => {});
                    }, 250 * attempt);
                    return;
                }
                video.style.display = "none";
                item.classList.add("bbt-item-error");
            });

            item.appendChild(video);
            try { observer.observe(video); } catch { video.src = gif.preview; }
        } else {
            const img = document.createElement("img");
            img.loading = "lazy";
            img.alt = gif.title || "GIF";
            img.src = gif.preview;

            let attempts = 0;
            let retryTimer = 0;
            img.addEventListener("error", () => {
                img.style.display = "none";
                if (attempts < 2) {
                    if (retryTimer) return;
                    attempts++;
                    const attempt = attempts;
                    retryTimer = setTimeout(() => {
                        retryTimer = 0;
                        item.classList.remove("bbt-item-error");
                        img.style.display = "";
                        img.src = retryMediaUrl(gif.preview, attempt);
                    }, 250 * attempt);
                    return;
                }
                item.classList.add("bbt-item-error");
            });

            item.appendChild(img);
        }

        const badge = document.createElement("span");
        badge.className = "bbt-item-send";
        badge.textContent = "Send";
        item.appendChild(badge);

        item.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            sendGif(gif, e.shiftKey, item);
        });

        return item;
    }

    async function runSearch(query, append = false) {
        const view = state.views.tenor;
        if (!view) return;
        if (append && (view.loading || !view.next)) return;

        const reqId = append ? view.reqId : ++view.reqId;
        view.query = query;

        if (!append) {
            view.items = [];
            view.next = "";
            view.grid = null;
            showSkeleton(view.content);
        }

        view.loading = true;

        try {
            const pos = append ? view.next : "";
            const data = await fetchGifs(query, pos);
            if (!state.views.tenor || reqId !== view.reqId) return;

            const fresh = [];
            const seen = new Set(view.items.map((g) => g.id));
            for (const gif of data.items) {
                if (seen.has(gif.id)) continue;
                seen.add(gif.id);
                fresh.push(gif);
            }
            view.items.push(...fresh);
            view.next = data.next || "";

            if (!append) {
                view.content.innerHTML = "";
                const grid = document.createElement("div");
                grid.className = "bbt-grid";
                view.content.appendChild(grid);
                view.grid = grid;
            }

            if (view.grid) {
                const observer = getObserver(view);
                for (const gif of fresh) view.grid.appendChild(renderItem(view, gif, observer));
            }

            if (!view.items.length) {
                showEmpty(view.content, "No GIFs found", query ? "Try a different search" : "Tenor returned nothing");
            } else if (append && !fresh.length && !view.next) {
                const end = document.createElement("div");
                end.className = "bbt-end";
                end.textContent = "That's everything";
                view.content.appendChild(end);
            }
        } catch (e) {
            if (!state.views.tenor || reqId !== view.reqId) return;
            warn("Tenor search failed", e);
            if (!append || !view.items.length) {
                const msg = e.status === 429
                    ? "Tenor is rate limiting requests — try again in a moment."
                    : (e.message || "Unknown error");
                showEmpty(view.content, "Could not load GIFs", msg, () => runSearch(query, false));
            }
        } finally {
            if (state.views.tenor === view) view.loading = false;
        }
    }

    // ── Native tab clicks / picker close ─────────────────────────────────────

    document.addEventListener("click", (e) => {
        if (!state.activeKind) return;
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        if (target.closest("[data-bbt-panel], [data-bbt-tab]")) return;

        const label = (target.closest('button, [role="button"], [role="tab"]') || target).textContent || "";
        if (/^\s*(gifs?|stickers?|emojis?)\s*$/i.test(label.trim())) deactivateView();
    }, true);

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            if (state.floating) closeFloating();
            else if (state.activeKind) deactivateView();
        }
        if (e.ctrlKey && e.shiftKey && (e.key === "G" || e.key === "g")) {
            e.preventDefault();
            e.stopPropagation();
            toggleFloating();
        }
    }, true);

    // ═══════════════════════════════════════════════════════════════════════
    // BOOT
    // ═══════════════════════════════════════════════════════════════════════

    function boot() {
        installStyles();

        const observer = new MutationObserver(() => scheduleSync());
        observer.observe(document.body, { childList: true, subtree: true });

        window.addEventListener("resize", () => {
            if (state.activeKind && state.root) positionOverlay(state.root);
        });

        scheduleSync(50);
        log("Discord TNE loaded — open Discord's GIF/emoji picker and click the Emotes or Tenor tab");

        // Small debug/test handle for the console.
        try {
            const W = (typeof unsafeWindow !== "undefined") ? unsafeWindow : window;
            W.DiscordTNE = {
                open: () => {
                    state.root = findPickerRoot();
                    if (state.root) { injectEntryPoint(state.root); activateView("tenor"); }
                    return !!state.root;
                },
                openEmotes: () => {
                    state.root = findPickerRoot();
                    if (state.root) { injectEntryPoint(state.root); activateView("emotes"); }
                    return !!state.root;
                },
                openFloating,
                close: () => { closeFloating(); deactivateView(); },
                debug: () => {
                    const root = findPickerRoot();
                    const info = root ? findTabInfo(root) : null;
                    const stores = getDiscordStores();
                    const out = {
                        pickerFound: !!root,
                        pickerClass: root ? root.className : null,
                        tabsFound: info ? {
                            gif: info.gifEl.textContent.trim(),
                            sticker: info.stickerEl.textContent.trim(),
                            emoji: info.emojiEl.textContent.trim(),
                            rowClass: info.row.className,
                        } : null,
                        mode: state.mode,
                        activeKind: state.activeKind,
                        floating: state.floating,
                        customTabs: {
                            emotes: !!state.tabs.emotes,
                            tenor: !!state.tabs.tenor,
                        },
                        stores: stores ? {
                            emoji: !!stores.emojiStore,
                            stickers: !!stores.stickerStore,
                            guilds: !!stores.guildStore,
                            pendingReply: !!stores.pendingReplyStore,
                            messageActions: !!stores.messageActions,
                            dispatcher: !!stores.fluxDispatcher,
                            dispatchers: stores.fluxDispatchers ? stores.fluxDispatchers.length : 0,
                        } : null,
                        emoteData: stores ? (() => {
                            try {
                                const data = collectServerEmotes();
                                return data ? {
                                    servers: data.groups.length,
                                    emojis: data.totalEmojis,
                                    stickers: data.totalStickers,
                                    lottieSkipped: data.totalLottie,
                                } : null;
                            } catch (e) {
                                return { error: String(e) };
                            }
                        })() : null,
                    };
                    console.table(out);
                    return out;
                },
            };
            // Backwards-compatible alias for the old console helper name.
            W.BringBackTenor = W.DiscordTNE;
        } catch { /* ignore */ }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CSS
    // ═══════════════════════════════════════════════════════════════════════

    const CSS = `
    /* ── Tenor tab ─────────────────────────────────────────────────────── */
    .bbt-tab {
        position: relative;
    }
    .bbt-tab.bbt-tab--active,
    .bbt-tab.bbt-tab--active * {
        color: var(--brand-500, #5865f2) !important;
    }
    .bbt-tab.bbt-tab--active::after {
        content: "";
        position: absolute;
        left: 18%;
        right: 18%;
        bottom: 0;
        height: 2px;
        border-radius: 2px;
        background: var(--brand-500, #5865f2);
    }

    /* Header fallback button (when Discord's tab row can't be identified) */
    .bbt-header-btn {
        flex: 0 0 auto;
        margin-left: 8px;
        padding: 6px 12px;
        border: 0;
        border-radius: 8px;
        background: var(--brand-500, #5865f2);
        color: #fff;
        font: inherit;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        align-self: center;
    }
    .bbt-header-btn:hover {
        background: var(--brand-560, #4752c4);
    }
    .bbt-header-btn.bbt-header-btn--active {
        box-shadow: 0 0 0 2px var(--background-modifier-accent, rgba(255,255,255,.15));
    }

    /* ── Panel ─────────────────────────────────────────────────────────── */
    .bbt-panel {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 500;
        display: flex;
        flex-direction: column;
        min-height: 0;
        background: var(--background-floating, #313338);
        color: var(--text-normal, #dbdee1);
        font-family: var(--font-primary, "gg sans", "Noto Sans", sans-serif);
        font-size: 14px;
        overflow: hidden;
        contain: layout paint;
    }
    .bbt-panel [hidden] {
        display: none !important;
    }
    .bbt-panel.bbt-panel--floating {
        position: fixed;
        left: auto;
        top: auto;
        right: 40px;
        bottom: 88px;
        width: min(440px, 92vw);
        height: min(560px, 80vh);
        border-radius: 12px;
        box-shadow: 0 8px 32px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.06);
        z-index: 2147483000;
    }

    .bbt-toolbar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 10px 10px 8px;
        flex: 0 0 auto;
    }
    .bbt-search-wrap {
        flex: 1 1 auto;
        min-width: 0;
    }
    .bbt-search {
        box-sizing: border-box;
        width: 100%;
        padding: 8px 11px;
        border: 0;
        border-radius: 8px;
        background: var(--background-tertiary, #1e1f22);
        color: var(--text-normal, #dbdee1);
        font: inherit;
        font-size: 13px;
        outline: none;
        transition: box-shadow .15s ease;
    }
    .bbt-search::placeholder {
        color: var(--text-muted, #949ba4);
    }
    .bbt-search:focus {
        box-shadow: 0 0 0 2px var(--brand-500, #5865f2);
    }

    .bbt-icon-btn {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--interactive-normal, #b5bac1);
        cursor: pointer;
        transition: background .12s ease, color .12s ease;
    }
    .bbt-icon-btn:hover {
        background: var(--background-modifier-hover, rgba(78,80,88,.3));
        color: var(--interactive-hover, #dbdee1);
    }

    .bbt-body {
        flex: 1 1 auto;
        min-height: 0;
        display: flex;
        flex-direction: column;
    }

    .bbt-content {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 0 8px;
        scrollbar-width: thin;
        scrollbar-color: var(--scrollbar-thin-thumb, #1a1b1e) transparent;
    }
    .bbt-content::-webkit-scrollbar { width: 6px; }
    .bbt-content::-webkit-scrollbar-thumb {
        background: var(--scrollbar-thin-thumb, #1a1b1e);
        border-radius: 3px;
    }

    .bbt-grid {
        column-width: 140px;
        column-gap: 8px;
        padding: 2px 0 10px;
    }
    .bbt-item {
        position: relative;
        break-inside: avoid;
        margin-bottom: 8px;
        border-radius: 8px;
        overflow: hidden;
        cursor: pointer;
        background: var(--background-secondary-alt, #232428);
        transition: transform .1s ease, box-shadow .12s ease;
    }
    .bbt-item:hover {
        transform: scale(1.015);
        box-shadow: 0 4px 16px rgba(0,0,0,.35);
    }
    .bbt-item video,
    .bbt-item img {
        display: block;
        width: 100%;
        height: auto;
        min-height: 60px;
        max-height: 280px;
        object-fit: cover;
    }
    .bbt-item-send {
        position: absolute;
        right: 6px;
        bottom: 6px;
        padding: 3px 8px;
        border-radius: 4px;
        background: var(--brand-500, #5865f2);
        color: #fff;
        font-size: 10px;
        font-weight: 800;
        letter-spacing: .5px;
        text-transform: uppercase;
        opacity: 0;
        transform: translateY(4px);
        transition: opacity .12s ease, transform .12s ease;
        pointer-events: none;
    }
    .bbt-item:hover .bbt-item-send {
        opacity: 1;
        transform: translateY(0);
    }
    .bbt-item.bbt-sent::after {
        content: "✓ Sent";
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(35,165,90,.82);
        color: #fff;
        font-size: 14px;
        font-weight: 800;
        letter-spacing: .4px;
    }
    .bbt-item.bbt-item-error {
        min-height: 90px;
    }
    .bbt-item.bbt-item-error::before {
        content: "GIF";
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--text-muted, #949ba4);
        font-size: 12px;
        font-weight: 800;
        letter-spacing: 1px;
        opacity: .55;
    }

    .bbt-footer {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 12px;
        border-top: 1px solid var(--background-modifier-accent, rgba(79,84,92,.48));
        color: var(--text-muted, #949ba4);
        font-size: 11px;
        user-select: none;
    }
    .bbt-hint {
        text-align: right;
    }

    /* ── States ────────────────────────────────────────────────────────── */
    .bbt-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 46px 20px;
        color: var(--text-muted, #949ba4);
        text-align: center;
    }
    .bbt-state-title {
        font-size: 14px;
        font-weight: 700;
        color: var(--text-normal, #dbdee1);
    }
    .bbt-state-sub {
        font-size: 12px;
        max-width: 320px;
        word-break: break-word;
    }
    .bbt-btn {
        padding: 6px 14px;
        border: 0;
        border-radius: 6px;
        background: var(--background-modifier-hover, rgba(78,80,88,.4));
        color: var(--text-normal, #dbdee1);
        font: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
    }
    .bbt-btn:hover { filter: brightness(1.1); }
    .bbt-btn-primary {
        background: var(--brand-500, #5865f2);
        color: #fff;
    }
    .bbt-retry { margin-top: 4px; }

    .bbt-skeleton {
        column-width: 140px;
        column-gap: 8px;
        padding: 2px 0 10px;
    }
    .bbt-skeleton-item {
        break-inside: avoid;
        margin-bottom: 8px;
        border-radius: 8px;
        background: var(--background-secondary-alt, #232428);
        animation: bbt-shimmer 1.4s ease infinite;
    }
    @keyframes bbt-shimmer {
        0%, 100% { opacity: .45; }
        50% { opacity: .8; }
    }

    .bbt-end {
        padding: 10px 0 16px;
        color: var(--text-muted, #949ba4);
        font-size: 11px;
        text-align: center;
    }

    /* ── Settings ──────────────────────────────────────────────────────── */
    .bbt-settings {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 14px;
        display: flex;
        flex-direction: column;
        gap: 14px;
    }
    .bbt-settings-title {
        font-size: 15px;
        font-weight: 800;
        color: var(--header-primary, #f2f3f5);
    }
    .bbt-check {
        display: flex;
        align-items: center;
        gap: 9px;
        font-size: 13px;
        cursor: pointer;
    }
    .bbt-check input { accent-color: var(--brand-500, #5865f2); }
    .bbt-field {
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 12px;
        color: var(--text-muted, #949ba4);
    }
    .bbt-field em { font-style: normal; opacity: .7; }
    .bbt-field input {
        padding: 8px 10px;
        border: 0;
        border-radius: 6px;
        background: var(--background-tertiary, #1e1f22);
        color: var(--text-normal, #dbdee1);
        font: inherit;
        font-size: 13px;
        outline: none;
    }
    .bbt-field input:focus { box-shadow: 0 0 0 2px var(--brand-500, #5865f2); }
    .bbt-settings-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: auto;
    }

    /* ── Server emotes ─────────────────────────────────────────────────── */
    .bbt-header-btn + .bbt-header-btn {
        margin-left: 4px;
    }
    .bbt-servers {
        flex: 0 0 auto;
        display: flex;
        gap: 6px;
        overflow-x: auto;
        overflow-y: hidden;
        padding: 0 10px 8px;
        scrollbar-width: thin;
    }
    .bbt-server {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        gap: 6px;
        max-width: 170px;
        padding: 4px 8px;
        border: 0;
        border-radius: 6px;
        background: var(--background-secondary-alt, #232428);
        color: var(--text-muted, #949ba4);
        font: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
    }
    .bbt-server:hover {
        background: var(--background-modifier-hover, rgba(78,80,88,.3));
        color: var(--text-normal, #dbdee1);
    }
    .bbt-server--active {
        background: var(--brand-500, #5865f2);
        color: #fff;
    }
    .bbt-server img,
    .bbt-server-initials {
        flex: 0 0 auto;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        object-fit: cover;
    }
    .bbt-server-initials {
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--background-tertiary, #1e1f22);
        font-size: 9px;
        font-weight: 800;
    }
    .bbt-server-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .bbt-emotes-content {
        padding: 0 10px;
    }
    .bbt-server-header {
        display: flex;
        align-items: center;
        gap: 7px;
        margin: 10px 0 6px;
        color: var(--header-primary, #f2f3f5);
        font-size: 12px;
        font-weight: 700;
    }
    .bbt-server-header img,
    .bbt-server-header .bbt-server-initials {
        width: 20px;
        height: 20px;
    }
    .bbt-server-header-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .bbt-server-header-meta {
        margin-left: auto;
        color: var(--text-muted, #949ba4);
        font-size: 11px;
        font-weight: 500;
        white-space: nowrap;
    }
    .bbt-section-label {
        margin: 8px 0 4px;
        color: var(--text-muted, #949ba4);
        font-size: 10px;
        font-weight: 800;
        letter-spacing: .6px;
        text-transform: uppercase;
    }
    .bbt-emote-grid {
        display: grid;
        gap: 4px;
        margin-bottom: 4px;
    }
    .bbt-emote-grid--emoji {
        grid-template-columns: repeat(auto-fill, minmax(34px, 1fr));
    }
    .bbt-emote-grid--sticker {
        grid-template-columns: repeat(auto-fill, minmax(74px, 1fr));
        gap: 6px;
    }
    .bbt-emote {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        aspect-ratio: 1;
        padding: 2px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        cursor: pointer;
    }
    .bbt-emote:hover {
        background: var(--background-modifier-hover, rgba(78,80,88,.3));
    }
    .bbt-emote img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: contain;
    }
    .bbt-emote--sticker img {
        max-height: 82px;
    }
    .bbt-emote--error img {
        visibility: hidden;
    }
    .bbt-emote--error::after {
        content: "?";
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 6px;
        background: var(--background-secondary-alt, #232428);
        color: var(--text-muted, #949ba4);
        font-size: 12px;
        font-weight: 800;
    }
    .bbt-emote-badge {
        position: absolute;
        right: 2px;
        bottom: 2px;
        padding: 0 3px;
        border-radius: 3px;
        background: rgba(0,0,0,.65);
        color: #fff;
        font-size: 8px;
        font-weight: 800;
        letter-spacing: .3px;
    }
    .bbt-emote--sent::after {
        content: "✓";
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 6px;
        background: rgba(35,165,90,.82);
        color: #fff;
        font-size: 16px;
        font-weight: 900;
    }
    .bbt-emotes-count {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    /* ── Toasts ────────────────────────────────────────────────────────── */
    .bbt-toast-host {
        position: fixed;
        left: 50%;
        bottom: 24px;
        z-index: 2147483647;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
        transform: translateX(-50%);
        pointer-events: none;
    }
    .bbt-toast {
        max-width: 380px;
        padding: 9px 14px;
        border-radius: 8px;
        background: var(--background-floating, #111214);
        color: var(--text-normal, #f2f3f5);
        font-family: var(--font-primary, "gg sans", sans-serif);
        font-size: 13px;
        font-weight: 600;
        box-shadow: 0 6px 22px rgba(0,0,0,.45);
        opacity: 0;
        transform: translateY(8px);
        transition: opacity .16s ease, transform .16s ease;
    }
    .bbt-toast--in { opacity: 1; transform: translateY(0); }
    .bbt-toast--success { border-left: 3px solid #23a55a; }
    .bbt-toast--error { border-left: 3px solid #f23f43; }
    .bbt-toast--info { border-left: 3px solid var(--brand-500, #5865f2); }
    `;

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
        boot();
    }
})();
