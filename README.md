# Lumen RXD Wallet — Chrome extension

A self-custody wallet for [Radiant](https://radiantblockchain.org) (RXD) as a
Manifest V3 Chrome extension. The recovery phrase is generated, encrypted and used
to sign entirely inside the extension; no server ever sees a private key.

Formerly *Radiant Wallet* — the same app under the name the Android build moved to
in 1.1.0. Nothing about its identity changed: same storage keys, same vault format,
so an existing wallet keeps working.

This is a port of the Android build in `birnie247/radiant-wallet-android` — the
wallet, signing, token, chain-check and name code and the screens are the same
TypeScript, synced through Android **2.0.1**. What differs is everything that
touched a native layer, because a browser extension has no Keystore, no
`FLAG_SECURE`, no camera prompt it can show and no popup that survives a click
outside.

| | |
| --- | --- |
| Manifest | V3, `minimum_chrome_version: 116` |
| Permissions | `storage` and `offscreen` — no host permissions, no content scripts |
| Popup size | 400 × 600 |
| Licence | MIT, with Apache-2.0 artwork |

**Contents:** [Install](#install) · [What changed from the Android app](#what-changed-from-the-android-app) ·
[Names](#names) · [Glyph tokens](#glyph-tokens) ·
[Security model](#security-model) · [MV3 constraints that shaped this](#mv3-constraints-that-shaped-this) ·
[SPV](#spv-proving-transactions-instead-of-trusting-the-server) ·
[Background updates](#background-updates-offscreen-document) · [Architecture](#architecture) ·
[Releasing](#releasing) · [Testing](#testing) · [Known limitations](#known-limitations) · [Licence](#licence)

---

## Install

**From a release (no build tools):** download
`lumen-rxd-wallet-extension-<version>.zip` from
[Releases](https://github.com/birnie247/radiant-wallet-chrome/releases/latest),
extract it, then open `chrome://extensions` → enable **Developer mode** → **Load
unpacked** → select the extracted folder.

**From source:**

```bash
npm install
npm run build      # → dist/
```

Same last two steps, pointed at `dist`.

There is no packaged `.crx`: Chrome will not install one from outside the Web Store
without extra steps, and an unpacked build is the honest way to run code you
compiled yourself. Chrome will note that the extension is not from the store —
that is expected for sideloaded code you can read.

For UI work there is also a plain dev server (`npm run dev`), but a browser tab is
not an extension: `chrome.storage` is absent, so the wallet persists nothing and
forgets everything on reload.

## What changed from the Android app

| Android | Here | Why |
| --- | --- | --- |
| Biometric unlock + biometric send confirmation | **Removed** — passphrase only | No Keystore-backed key exists in a browser. The WebAuthn/passkey path cannot unwrap a locally stored key without an authenticator that supports `hmac-secret`; imitating hardware-backed auth would be worse than not offering it |
| Auto-lock when backgrounded | **Stay unlocked** timeout (0 s / 1 / 5 / 15 / 60 min, default 5 min) | A popup is destroyed rather than backgrounded, so there is nothing to detect. The unlock is kept in `chrome.storage.session` and expires on a timestamp |
| `FLAG_SECURE` blocks screenshots | **Not possible** | Extensions cannot block screen capture. The seed sheet therefore re-asks for the passphrase and says so plainly |
| `localStorage` | `chrome.storage.local` | `localStorage` does not exist in an MV3 service worker, and extension state belongs in extension storage. See [storage.ts](src/lib/storage.ts) |
| Native `OpenUrl` plugin | `chrome.tabs.create`, still host-allowlisted | No WebView to escape; the allowlist stays so the wallet is not a URL launcher |
| Electrum socket dies with the app | Socket lives only while the popup is open | See [Known limitations](#known-limitations) |
| QR scanner (Scan in the bottom bar and beside To) | **Not here** — the bar is Home, Tokens, Activity, Settings | A popup closes when Chrome asks for the camera, so the prompt can never be answered. A `radiant:` link can still be pasted into To |
| Payment notifications through Google's push service | **Not here** — Settings has **Background updates** in that place | The offscreen watcher already lights the toolbar badge while Chrome is open, with no new permission and no third party. See [Background updates](#background-updates-offscreen-document) |
| The record of a payment that may have gone out, in a native store | `chrome.storage.local`, and the payment waits for the write | A popup can close at any moment; see `src/lib/paymentRecordStore.ts` |
| Theme applied before the first paint from `localStorage` | A copy of the theme in the popup's `localStorage`, read by `public/startup.js` | The setting itself is in `chrome.storage.local`, which cannot be read that early |
| Android's Back button, vibration, system-bar colours | **Not here** | No browser equivalent. The line on Home still pulses when a payment arrives while the popup is open |

Sending still requires the passphrase **every time**, and the secret that comes back
must belong to the wallet on screen (`src/lib/reauth.ts`).

**Kept in step with the Android build:** this extension is synced with Android
**2.0.1**. Since 1.4.0 that brought across:

- the payment fixes of 1.5.0: an address starting with `3` is refused (1.4.0
  sent to it in a way that destroyed the money), a comma is the decimal point,
  the Fast fee and Max work, and a payment whose answer was lost is looked up
  instead of sent again;
- the token fixes of 1.5.0: amounts are whole base units, every input is signed
  with its own key, and a token is read from its own transaction;
- change passphrase, restore with a BIP39 passphrase or account, the three-word
  backup check and the wait after wrong passphrases;
- paying a `.rxd` name, the names the wallet holds, and two-character names
  (1.6, 1.7 and 2.0.1; see [Names](#names));
- the 2.0 look: the bottom bar, the Activity tab, Send in three steps, Settings
  as pages, the theme choice and hiding the balance.

The storage keys and the vault format are unchanged, so a wallet stored by
extension 1.4.0 opens after the update; `npm run check:upgrade` proves it. A
shared source file differs from Android's only where the table above says it
must, and the same checks run in both projects, so the two clients cannot drift
apart silently.

## Names

- **Paying a name.** Typing a name ending `.rxd` in To asks `rxdexplorer.com` and
  `radiantcore.org` which address it points to. Each sees the name, your IP
  address and the extension's ID, which Chrome adds to every request an
  extension makes; nothing about your wallet. If both agree, the name is paid
  like an address. If
  only one answers, the wallet warns and asks you to confirm the address. If they
  disagree, it refuses. The address is always shown in full, and the name is
  looked up again when you press Review. This is a check against a second
  operator, not a proof on the chain.
- **Your own names.** With **Show my names** on, the wallet sends its used
  addresses and its current receive address, at most 100, to `rxdexplorer.com`
  after unlocking and again as it refreshes, in a request body, so that server
  sees those addresses together. Each name it reports is then looked up at both
  servers by name only. Home shows how many names pay the wallet; Receive lists
  them. It is on by default while the wallet uses the default server, which
  already sees those addresses, and off until you turn it on with another
  operator's server. The list is kept in memory only.
- **Switching it off.** Settings → Names has both switches. With name lookups
  off, nothing is asked and you paste an address.
- Neither host needs a host permission: both allow requests from any origin.
  The wallet cannot register, renew, re-point or transfer names.

## Glyph tokens

`src/lib/glyphs.ts` is the Android token data layer, unchanged except for the
metadata cache, which uses the extension's storage shim instead of
`localStorage`:

- **Discovery** queries the ZEROED-ref NFT/FT scripthashes of each address — the
  index keys ElectrumX actually uses. Every token output is then read from its
  own transaction, whose bytes must hash to its id, and its script must hash
  back to the query. A lying server can neither sneak a foreign script into
  signing nor name a token the wallet does not hold.
- **Identity is the ref**, never name or ticker: two tokens can share a string.
- **Metadata** comes from the reveal transaction's `gly` CBOR envelope. Decoded
  payloads are size-capped, and icons are limited to raster MIME types rendered
  as `data:` URIs — SVG/markup is dropped at the boundary, not in the UI.
- **Sending** (whole NFT / whole or partial FT) takes three steps, like an RXD
  payment. The fee comes only from token-free RXD in the wallet, and each input
  is signed with its own key. A token output is never spent as a fee, so sending
  cannot burn the token. Amounts are whole base units, from 1 up. An address
  starting with `3` is refused. Every transfer re-authenticates with the
  passphrase, exactly like an RXD payment — the Android build's biometric option
  has no browser equivalent.
- **Live updates**: the foreground subscribes to the token scripthashes too
  (`includeTokens`), for the used addresses and the next fresh ones, and the
  background watch list carries the same hashes, so an incoming token lights the
  toolbar badge while the popup is closed.

Token sends are proven on mainnet by the Android build's live harness; this
extension shares that code and verifies the guards offline in `check:browser`
and `check:glyphs`, but has not yet made its own funded token send — start small.

## Security model

**What protects the seed**

- **At rest:** AES-256-GCM under PBKDF2-SHA256 (600,000 iterations), 12-character
  minimum passphrase, in `chrome.storage.local`. Only ciphertext is stored.
- **This extension is unreachable from the web.** No content scripts, no
  `web_accessible_resources`, no `externally_connectable`, no host permissions.
  Nothing a page can do reaches the wallet — in exchange there is no dApp provider,
  which was a deliberate choice rather than an oversight.
- **Unlock lifetime is bounded and configurable.** The unlocked secret lives in
  `chrome.storage.session`, which Chrome documents as memory-only: never written to
  disk, cleared when the browser closes. Setting *Immediately* stores nothing at
  all, so every popup open costs a passphrase.
- **Every payment re-authenticates**, even inside an unlocked session.
- **Wrong passphrases cost time.** After three, each further try waits 30
  seconds, doubling up to 15 minutes. Closing the popup does not reset it.
- **A new wallet is checked before it is saved.** Setup asks for three words of
  the new recovery phrase back, and can no longer write over a wallet that is
  already stored.
- **Lock ends everything.** Locking drops the remembered unlock and every
  connection of the session; work still running cannot bring the wallet back.
- **A stated Content-Security-Policy.** The manifest allows scripts, styles and
  fonts from the extension only, images also from `data:`, and connections to
  `wss:`, the two price services and the two name servers. `npm run check:csp`
  runs the built popup under exactly that policy.
- **Delete wallet removes everything** the extension stored: the vault, the
  remembered unlock, settings, caches, the watch list and payment records. Only
  the toolbar badge's own counter is written again, as 0, when the popup opens.
- **A full store is not silent.** Chrome gives an extension 10 MB. The token
  cache keeps itself within 4 MB of it, and the vault and the payment record are
  written with the answer awaited, so a wallet Chrome did not store is not
  reported as saved.

**What is weaker than the Android build, stated plainly:** no hardware-backed key, no
biometric, no screen-capture blocking, and the unlocked secret sits in
browser-managed memory rather than a TEE. The passphrase is the only door, which is
why its minimum length and KDF cost were not relaxed for browser convenience.

## MV3 constraints that shaped this

Three that cost real time, recorded so they aren't rediscovered:

1. **The Radiant SDK bundles msgpackr, which generates codec functions with
   `new Function`.** MV3 forbids that. msgpackr detects the failure and degrades,
   but "it degrades" is an assumption — `npm run check:csp` serves the build under
   the manifest's policy and generates a recovery phrase through the UI to prove
   the crypto path works with **zero** CSP violations.
2. **Vite injects an inline modulepreload polyfill**, which `script-src 'self'`
   blocks. Hence `build.modulePreload.polyfill = false`. The startup watchdog is
   a plain script of its own (`public/startup.js`), not part of the bundle, so it
   can still report a bundle that fails to evaluate; a module would not do, as
   Vite merges every module the page names into one bundle. The app disarms it
   once it is up, so a later error never replaces the wallet with a report.
3. **Chrome 137+ removed the `--load-extension` switch.** Automated unpacked loading
   now goes through the CDP `Extensions.loadUnpacked` command with
   `--enable-unsafe-extension-debugging`. The old flag silently loads nothing and
   every `chrome-extension://` URL comes back blocked.
4. **An offscreen document does not get `chrome.storage`.** It sits outside the
   offscreen API subset, so the background watcher cannot read the watch list itself:
   the service worker pushes configuration to it by message and answers a
   `watch:hello` on startup. A runtime `Cannot read properties of undefined (reading
   'onChanged')` is how that surfaced — and why the extension check asserts the
   watcher's socket state rather than merely that a document exists.

## SPV: proving transactions instead of trusting the server

`src/lib/spv.ts` removes "believe the Electrum server" from the wallet:

1. **Header proof of work** — every block hash must meet the target its own `bits`
   encodes.
2. **Chain linkage from a pinned checkpoint** — `CHECKPOINT` names one block (hash
   and height) this build trusts; the server's header at that height is re-hashed
   and compared before anything else is believed, then every header up to the tip
   must name its predecessor.
3. **Merkle inclusion** — each confirmed transaction's branch is folded and
   compared with that block's merkle root.
4. **Transaction binding** — the transaction id must equal the hash of the body the
   server returned, so a substituted transaction cannot ride an older proof.

Three constants were measured against mainnet rather than assumed, and each would
have produced a verifier that silently never fails if guessed:

| Fact | Reality |
| --- | --- |
| Block hash / proof of work | double **SHA-512/256** — double SHA-256 does *not* satisfy the target |
| Transaction id | double **SHA-256** |
| Merkle tree | double **SHA-256**, a different hash from proof of work |

The tip the check runs to must be within two blocks of an independent
operator's, so the server cannot stop the check early. A claimed tip beyond what
the time since the checkpoint allows is refused before a header is downloaded,
and headers are checked batch by batch as they arrive.

Results are visible in the UI: proven rows carry a **✓ proven** badge. On Home
the line under the balance is lit only while the chain is verified, no proof has
failed, the servers agree and the last refresh worked; the words under it say
`Chain verified to block N`, or why it is not, and open the details. The light
is about the chain: the balance is what the server reports, and the details say
so.

**What this does not do.** Radiant retargets difficulty on *every* block (398 of 400
consecutive mainnet headers carry a different `bits`), so checking the adjustment
rule needs the consensus formula, which this build does not implement. Instead each
header's target must stay within `MAX_TARGET_FACTOR` (2×) of the checkpoint's. That
bounds the damage — forging blocks from the checkpoint still costs at least half the
real work over that span, which at Radiant's difficulty nobody can do — but it is a
bound, not a proof. The trade-off runs the other way too: a genuine hash-rate
collapse could make the wallet refuse to sync until a new checkpoint ships. That is
a loud, recoverable failure rather than a silent one, and it is why the checkpoint
sits near the tip.

Updating the checkpoint is a one-line change in `spv.ts`; the test suite prints the
live tip so picking a new one is a copy-and-paste.

## Background updates (offscreen document)

An MV3 service worker is terminated when idle and cannot hold a WebSocket, so the
extension uses an **offscreen document** to keep one open while the popup is closed.
When a watched address moves, that document tells the service worker, which lights
the toolbar badge; opening the popup clears it and rescans.

The design constraint that matters is that **the background never holds a key**. The
popup hands over only what is already public — an endpoint and the scripthashes of
the addresses worth watching (`src/lib/watchList.ts`) — so the watcher can keep
running while the wallet is locked without weakening the passphrase at all. The
offscreen document contains no SDK, no signing code and no secrets; it speaks raw
JSON-RPC for `blockchain.scripthash.subscribe` plus a keepalive ping, with backoff
reconnection.

Two consequences worth knowing:

- It is a **change signal, not a live balance**. The background cannot derive
  addresses or compute a balance, so the numbers still come from the popup's scan.
- It is **a privacy choice, not a security one**. Settings → *Stop background
  updates* closes the socket; while it is on, your server sees you watching those
  addresses even when the wallet is locked. Deleting the wallet also clears the list
  and stops the watcher.


## Architecture

```
popup.html              startup.js, then the app
offscreen.html          no UI; exists only to hold a WebSocket
src/
  main.tsx              hydrates storage, then mounts React
  App.tsx               the session, navigation and everything screens share
  background.ts         service worker: defaults, watcher lifecycle, badge
  offscreen.ts          background Electrum subscription (no keys, no SDK)
  lib/                  extension only:
    storage.ts          write-through mirror over chrome.storage.local
    session.ts          unlocked-session lifetime in chrome.storage.session
    watchList.ts        public watch list handed to the background
    openTab.ts          allowlisted explorer links via chrome.tabs
    paymentRecordStore.ts  the payment record, in chrome.storage.local
  lib/                  shared with Android:
    vault.ts            encrypted seed, passphrase change, wrong-passphrase wait
    wallet.ts           connect, BIP44 scan, UTXO fetch, build/broadcast,
                        coin-type detection on restore
    recipient.ts        what was typed in To: address, name or radiant: link
    waveNames.ts        .rxd name lookup at two servers
    ownNames.ts         the names this wallet holds
    unsettled.ts        a payment that may have gone out
    useSendFlow.ts      who, how much, review, sent
    glyphs.ts           Glyph token discovery, metadata, ref-safe sends
    history.ts          net effect and confirmation counts
    liveUpdates.ts      scripthash push subscriptions
    servers.ts          curated endpoints, user-added servers, connect budgets
    price.ts            RXD/USD, cached, opt-out
    reauth.ts           per-payment passphrase confirmation
    spv.ts              header PoW, chain linkage, merkle inclusion
    display.ts          theme and hiding the balance
    navStack.ts         the screens open, and the bottom bar
  components/           the bottom bar, the line on Home, sheets, the To field
  screens/              Onboarding, Unlock, Home, Activity, Receive, Send,
                        Tokens, TokenDetail, TokenSend, Settings and its pages
public/
  manifest.json         MV3 manifest, with the Content-Security-Policy
  startup.js            the chosen theme before the first paint, and a report
                        instead of a blank popup when the start fails
  icons/                generated by `npm run icons`
scripts/
  browser-path-check.ts crypto, signing, history, session, price, live updates
  names-check.ts        recipients and .rxd names
  glyph-helper-check.ts the token helpers
  ui-check.ts           colours and icons
  flow-check.mjs        the built popup, driven through its flows
  check-csp.mjs         the real bundle under the manifest's policy
  check-extension.mjs   installs the extension in Chrome and drives it
  check-upgrade.mjs     a 1.4.0 wallet, then this build over it
```

The service worker deliberately imports nothing: a shared chunk it had to fetch
would be one more way for the extension to fail at startup.

## Releasing

```bash
npm version patch            # or minor/major — the only place the version lives
npm run build                # prebuild stamps dist/manifest.json from package.json
npm run publish:release      # zips dist/ and attaches it to a GitHub release
```

`prebuild` runs `scripts/stamp-manifest.mjs`, so the manifest version can never drift
from `package.json` — the same drift that once left the Android app's About screen
showing an old version. `publish:release` refuses to publish if the built manifest
disagrees with the package.

The release asset is a zip written by `scripts/lib/zip.mjs`: deflate per entry, a
pinned 1980-01-01 timestamp and sorted entries, so the same tree produces a
byte-identical archive every time. It is a hand-written writer to avoid depending on
`zip`/`Compress-Archive` being installed; its output is verified by extracting with
the OS and comparing hashes.

Release notes are generated from the bytes being uploaded — size, SHA-256 and file
count are computed, never typed.

### Refresh the checkpoint

`CHECKPOINT` in `src/lib/spv.ts` should be bumped with each release: the chain moves
~288 blocks a day and the difficulty tolerance is relative to it. The test prints the
live tip; take a block ~150 deep, paste its height and hash, and `npm run check`
re-verifies from the new pin. The Android build pins the same block so both clients
agree.

## Testing

```bash
npm run typecheck
npm run check:browser     # crypto, signing, history, session, price, updates, SPV
npm run check:names       # recipients, .rxd names, the wallet's own names
npm run check:glyphs      # token helpers
npm run check:ui          # colours and icons
npm run check:csp         # the built bundle under the manifest's policy
npm run check:extension   # installs in Chrome, creates a wallet, reopens, deletes
npm run check:flows       # the built popup driven through its flows, simulated servers
npm run check             # all of the above, in order
npm run check:upgrade     # a wallet made in 1.4.0 opens in this build (needs the network)
```

`check:extension` matters most: it proves Chrome *accepts* the manifest, that
`chrome.storage.local` genuinely persists the vault, that a reload lands on
Unlock rather than offering to create a second wallet over the first, that the
wait after wrong passphrases outlives the popup, that a remembered unlock which
cannot connect ends on Unlock with the reason, and that deleting the wallet
leaves nothing behind. `check:csp`
proves the SDK runs without `unsafe-eval`. `check:browser` covers the money paths —
BIP39 derivation against a known vector, a signed transaction (sighash `0x41`,
correct pubkey), the ref-burn guard, connection-budget behaviour, and the Glyph
layer: zeroed-ref discovery hashes, CBOR envelope decoding (both push-length
forms), the raster-only icon boundary, token-free funding screening, the
over-balance send guards, token subscriptions and coin-type detection.

Each of these caught a real bug while being written: a missing-value/`0` collision
in the unlock-timeout parser, `localStorage` call sites that had never been moved to
`chrome.storage` (so nothing persisted in the extension), and a vacuous layout
assertion that compared the viewport to itself.

## Known limitations

1. **Background updates are a change signal, not a live balance.** An offscreen
   document keeps the subscription open and lights the toolbar badge when your
   addresses move, but the re-scan still happens when the popup opens: the
   background deliberately holds no keys, so it cannot derive or sign anything.
2. **Broadcast is proven only by one real send.** The first funded transaction was
   sent from the Android build by the project owner and broadcast successfully;
   everything up to a valid signature is verified in the test suite here too. That is
   real evidence, but one send is not a track record — start small.
3. **SPV is bounded, not complete.** Headers, chain linkage and merkle proofs are
   verified (see [SPV](#spv-proving-transactions-instead-of-trusting-the-server)),
   but the difficulty-adjustment rule is not, so the guarantee is "an attacker needs
   real work" rather than "an attacker cannot". Blocks older than the pinned
   checkpoint are unverified.
4. **No dApp provider.** Nothing is injected into pages; this is a wallet you open,
   not one websites can talk to.
5. **`chrome.storage.local` is not encrypted by the browser.** It is protected by the
   OS profile and the passphrase, not by Chrome.
6. **Screenshots cannot be blocked**, so the recovery-phrase sheet warns instead.
7. **No QR scanner and no payment notifications**, which the Android build has;
   see [What changed from the Android app](#what-changed-from-the-android-app).
8. **Names are checked, not proven.** Two operators must agree on a `.rxd` name;
   nothing is proven on the chain, and names cannot be registered here.
9. **No in-app mint** for Glyph tokens, in either client. A token can only be sent
   while the wallet holds token-free RXD for the fee.
10. **The big balance on Home shows whole RXD**; the full figure is on the line
    under it, as in the Android build.

## Licence

**MIT** — see [LICENSE](LICENSE). `src/assets/radiant-mark*.png` and the icons
generated from them are **Apache-2.0**, from the Radiant project; keep their
attribution.

Signing, ref-safety and Glyph logic come from
[`@radiant-core/sdk`](https://github.com/Radiant-Core/radiant-sdk) and
`@radiant-core/radiantjs` (MIT). The endpoint list is adapted from
[Photonic Wallet](https://github.com/RadiantBlockchain-Community/photonic-wallet).
This is an independent client, not affiliated with the Radiant Foundation.

Use at your own risk — this is unaudited software handling real money.


