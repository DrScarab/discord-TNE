<div align="center">
  <h1>Discord TNE</h1>
  <p><strong>Tenor 'n' Emotes</strong> — Tenor GIF search plus a server emoji/sticker picker inside Discord's expression picker, as a Tampermonkey userscript for web Discord.</p>

  [![Tampermonkey](https://img.shields.io/badge/Tampermonkey-Userscript-green?style=for-the-badge&logo=tampermonkey)](https://www.tampermonkey.net/)
  [![Version](https://img.shields.io/badge/Version-3.0.0-success?style=for-the-badge)](https://github.com/DrScarab/discord-TNE)
  [![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg?style=for-the-badge)](LICENSE)
</div>

<br />

## What it does

Discord moved its GIF picker to Klipy and the Tenor API was officially retired. **Discord TNE** adds a **Tenor** tab and an **Emotes** tab to the web Discord expression picker: Tenor GIF search, plus a searchable picker for your servers' custom emojis and stickers.

- **Tenor tab in the picker** — lives next to the native tabs, with a `Ctrl+Shift+G` floating window as a fallback.
- **Emotes tab** — your own servers' custom emojis and stickers, grouped by server, emojis before stickers, with search.
- **Use them anywhere** — clicking an emote inserts its CDN image URL into the chat box (Shift-click sends it immediately). No Nitro required.
- **Trending + search** — opens on trending, debounced search, infinite scroll for more results.
- **Masonry grid with moving previews** — lazy-loaded MP4 previews, only what's on screen.
- **Click to send** — posts the GIF straight to the current channel (or Shift-click to just insert the link).
- **Reply-aware** — Tenor clicks and Shift-click emote sends keep your active reply, honour the mention toggle, and clear the reply bar afterwards.
- **No API key needed** — uses Tenor's still-reachable app endpoint, with automatic key and HTML fallbacks.
- **Works with Discord's CSP** — requests go through `GM_xmlhttpRequest`; previews use `media.tenor.com`, which Discord already allows.
- **Survives Discord re-renders** — the tabs/panel are re-injected automatically.

> **About the Emotes tab:** it reads the same emoji and sticker stores Discord's own picker uses, so it sees every server emoji/sticker your client knows about, not just the tiles currently rendered. Discord does not let non-Nitro accounts render foreign custom emojis inline, so the script sends the CDN image URL instead. Discord displays that as an image embed (or a plain link if embed links are disabled in that channel). Lottie-format stickers (official animated packs) have no image asset and are skipped; server PNG/APNG/GIF stickers work.

> **About Tenor:** Google shut down the public Tenor API on 30 June 2026. Tenor.com itself still works, and `api.tenor.com/v1` still answers as of this writing. The script is built to degrade gracefully: it tries a working app key, then reads the key tenor.com embeds for itself, then falls back to parsing tenor.com's server-rendered data.

## Installation

1. Install **Tampermonkey** ([Chrome](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo), [Firefox](https://addons.mozilla.org/firefox/addon/tampermonkey/), [Edge](https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd)) — Violentmonkey also works.
2. Open the raw userscript: [`DiscordTNE.user.js`](https://raw.githubusercontent.com/DrScarab/discord-TNE/main/DiscordTNE.user.js).
3. Tampermonkey should offer to install it. If not, create a new script and paste the file contents.
4. If you previously installed the old **Bring Back Tenor** userscript, remove or disable that script first so two copies don't inject duplicate tabs.
5. Reload Discord (`https://discord.com/channels/...`).

Tampermonkey will ask to allow requests to `api.tenor.com`, `tenor.com`, and `media.tenor.com`. That is how the script bypasses Discord's Content-Security-Policy (a normal page `fetch` to Tenor is blocked by Discord's CSP).

## Usage

1. Open Discord's emoji/GIF picker (the smiley or GIF button in the chat bar).
2. Click the **Tenor** tab for GIF search.
3. Or click **Emotes** for your servers' custom emojis and stickers. Pick a server, search, then click to insert the image link; Shift-click sends it immediately.
4. In the Tenor tab, browse trending or type a search.
5. Click a GIF to send it; **Shift-click** to insert the direct link into the composer instead.

Extras:

- **Gear icon** inside the Tenor panel: toggle *send immediately*, choose whether to send through Discord's API or type into the composer, and set an optional custom Tenor API key.
- **Ctrl+Shift+G**: opens the same Tenor search as a floating window. Useful as a fallback if Discord ever changes the picker markup.
- **Console helpers**:
  ```js
  DiscordTNE.debug()       // what the script sees in the picker DOM + stores
  DiscordTNE.open()        // force-open the Tenor tab view
  DiscordTNE.openEmotes()  // force-open the server emojis/stickers view
  DiscordTNE.openFloating()
  ```

## How sending works

For Tenor, clicking a GIF first tries Discord's normal message endpoint with the already-logged-in web session (`POST /api/v9/channels/<id>/messages`). This is what makes "click = sent" instant and reliable. If that is unavailable (for example the session token cannot be read), the script falls back to inserting the GIF URL into the composer, and finally to copying the link to the clipboard.

If you have an active **Reply**, API sends include Discord's reply reference and honor the mention toggle (`allowed_mentions.replied_user`), then clear the pending reply just like a normal send. If the API path is unavailable, the composer fallback keeps the reply active naturally. Shift-click emote sends use the same path, so they reply too.

For Emotes, a normal click inserts the emoji/sticker CDN URL into the composer; Shift-click sends it immediately. A URL is deliberately used instead of a base64 image: it is tiny, works in every channel, and Discord turns it into an image embed. It will **not** look like a native inline custom emoji to other people — Discord reserves that rendering for Nitro/external-emoji permissions. If a channel has embed links disabled, the receiver sees the URL as a link.

## Troubleshooting

**No Tenor or Emotes tab appears.** Run `DiscordTNE.debug()` in the DevTools console and check `pickerFound` / `tabsFound`. If `tabsFound` is `null`, Discord's tab labels are not the expected *GIFs / Stickers / Emoji* text — the script should then add **Emotes** and **Tenor** buttons next to the picker search bar instead. If neither appears, use **Ctrl+Shift+G** and please open an issue with the `debug()` output.

**The Emotes tab says it can't read your server emotes.** Discord's stores are loaded lazily. Open the normal **Emoji** or **Sticker** tab once, close it (or leave the picker open), then press the reload button in the Emotes tab. `DiscordTNE.debug()` shows whether the stores were found under `stores`.

**Emotes show a "?" tile.** The CDN image failed to load. Check `debug()` / the console for the URL; it may be a stale emoji or a temporary CDN issue. The reload button re-reads the stores.

**Tenor shows GIF placeholders on first open.** Previews retry automatically after the picker settles; if it persists, search or click the Tenor tab again and include your console output in an issue.

**"Could not load GIFs".** The Tenor endpoint may be rate-limiting or blocked. Try again in a moment, or set a Tenor API key in the panel's settings. The script automatically falls back to scraping tenor.com if the JSON endpoint fails.

**GIFs send as a link instead of an embed.** Discord decides how to render external URLs. The script sends the direct `.gif` URL, which normally embeds; very large GIFs may hit Discord's embed limits. Try a smaller result or use Shift-click and attach/paste manually.

**Nothing sends, link gets copied.** Discord may have rejected the API send (permissions/captcha). The script falls back to the composer and clipboard; paste with `Ctrl+V` and press Enter.

**Reply bar stays open after sending.** This release tries all known Flux dispatchers and falls back to clicking the reply bar's X. If it still lingers, run `DiscordTNE.debug()` and open an issue with `stores.dispatchers` / `stores.pendingReply`.

## Repository contents

- `DiscordTNE.user.js` — the Tampermonkey userscript.
- `README.md`
- `LICENSE`

## Privacy

- No telemetry, analytics, ads or third-party servers beyond Tenor and Discord.
- Tenor requests (`api.tenor.com` / `tenor.com`) carry only the search query/locale needed for GIF search. No Discord data is sent to Tenor.
- Sending uses your existing Discord web session: the script reads the session token from the logged-in page at runtime to post the chosen message to Discord, then discards it. The token is not stored by the script, logged, or sent anywhere except Discord's own API.
- Emotes are read from Discord's in-memory stores on your machine. Only the emote URL you choose is placed in your composer (or sent when you Shift-click).
- Settings and the fetched Tenor key cache live in your browser's `localStorage`.
- The built-in `3Z0688EVWYKH` value is Tenor's shared GBoard client key (the same one used by Vencord), not a personal credential. You can override it with your own key in the Tenor settings.

## Credits

Discord TNE is based on [Bring Back Tenor](https://github.com/TheRealShieri/BringBackTenor) by [TheRealShieri](https://github.com/TheRealShieri), the original BetterDiscord plugin that inspired and provided the starting point for this work. The current userscript, its Emotes picker, reply handling and maintenance are by [DrScarab](https://github.com/DrScarab).

Issues and PRs: https://github.com/DrScarab/discord-TNE/issues

## License

MITNC-1.0 — see [LICENSE](LICENSE).
