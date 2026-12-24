# Sync with Android 2.0.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the extension from Android 1.4.0 parity to Android 2.0.1 parity, with the 2.0 look, without touching a stored wallet.

**Architecture:** Android's `src/` at tag `v2.0.1` replaces the shared source. The extension's own parts (storage mirror, remembered unlock, offscreen watcher, link opener, boot guard) are kept and wired back in. Phone-only modules are deleted and their call sites cut out of the screens.

**Tech Stack:** TypeScript, React 19, Vite 8, `@radiant-core/sdk` 0.2.1, `@radiant-core/radiantjs` 2.0.6, Manifest V3 (popup, service worker, offscreen document), headless Chrome over CDP for the checks.

**Spec:** `docs/superpowers/specs/2026-12-24-sync-android-2.0.1-design.md`

**Sources:** `ANDROID` below means a checkout of `birnie247/radiant-wallet-android` at tag `v2.0.1`. `ANDROID140` means the same repository at commit `a5f559c` (1.4.0), the base the extension was last synced from.

## Global Constraints

- Version `2.0.1` in `package.json`; the manifest is stamped from it.
- Manifest permissions stay exactly `storage` and `offscreen`. No host permissions, no content scripts, no `web_accessible_resources`.
- Storage keys and the vault format are unchanged. Every key Android reads from `localStorage` is read through `src/lib/storage.ts` here, under the same name.
- No `@capacitor/*` or `@capacitor-mlkit/*` dependency.
- Shared dependencies pinned as Android pins them: `@radiant-core/radiantjs` 2.0.6, `@radiant-core/sdk` 0.2.1, `buffer` 6.0.3, `cbor-x` 1.6.9, `js-sha512` 0.8.0, `qrcode` 1.5.4.
- Not built: QR scanning, Google push, fingerprint, screenshot blocking, vibration, Android Back, system-bar colours, name registration.
- A shared file differs from Android's only where the extension has to differ. No rewording of comments, no reformatting.
- The repository is public: no local paths, user names or private infrastructure in any committed file.
- Confirmation of a payment is the passphrase, every time.

## Review Focus

1. **The popup closes between the broadcast and the server's answer.** The payment's id must already be in `chrome.storage.local`. Test in Task 4 (flow check "record is stored before the broadcast").
2. **A remembered unlock exists and the server cannot be reached when the popup opens.** The user lands on Unlock with the reason, not on a blank or half-open Home. Test in Task 3.
3. **Lock is pressed while a re-scan runs.** The wallet stays locked, and reopening the popup asks for the passphrase. Test in Task 4 (Android's lock scenarios plus "remembered unlock is gone after a lock").
4. **Delete wallet.** Nothing is left in `chrome.storage.local` or `chrome.storage.session`, the theme copy in `localStorage` is gone and the watcher is told to stop. Test in Task 3.
5. **Wrong passphrases, then the popup is closed and reopened.** The wait still applies. Test in Task 3.

---

### Task 1: The shared library layer

**Files:**
- Replace from `ANDROID`: every file in `src/lib/`, `src/shims/`, `src/polyfills.ts`, `src/globals.d.ts`, `src/types.ts` that exists there, except the files listed under Delete.
- Keep (extension only): `src/lib/storage.ts`, `src/lib/session.ts`, `src/lib/watchList.ts`, `src/lib/openTab.ts`, `src/lib/explorer.ts` additions (`ALLOWED_EXPLORER_HOSTS`, `isAllowedExplorerUrl`).
- Delete (do not bring over): `src/lib/biometric.ts`, `screenSecurity.ts`, `useSecureScreen.ts`, `scanner.ts`, `push.ts`, `pushPlugin.ts`, `systemPrompt.ts`, `themeBars.ts`, `autoLock.ts`, `useAutoLock.ts`, `openUrl.ts`.
- Rewrite: `src/lib/paymentRecordStore.ts`.
- Modify: `package.json` (dependency pins, new check scripts), `src/lib/storage.ts`.
- Test: `scripts/browser-path-check.ts`, `scripts/names-check.ts`, `scripts/glyph-helper-check.ts`, with their `vite.*.config.ts`.

**Interfaces:**
- Produces: `storage.ts` gains `setItemDurably(key: string, value: string): Promise<void>` (rejects when the write fails), `removeItemDurably(key: string): Promise<void>` and `clearAll(): Promise<void>` (empties the mirror and `chrome.storage.local`).
- Produces: `paymentRecordStore` with Android's interface (`get`, `set`, `removeIf`, `clear`, and `RECORD_PREFIX`), backed by the durable storage calls.
- Produces: `display.ts` `saveTheme`/`loadTheme` through `storage.ts`, with `saveTheme` also writing the choice to the page's `localStorage` under `rxd.display.theme` (the copy the theme script reads), and `applyTheme` without `styleSystemBars`.
- Produces: `reauth.ts` with `ConfirmMethod = "passphrase"` and no biometric function; `useSendFlow.ts` without biometric state (`isAppPaused` call sites removed).

- [ ] **Step 1: Bring the checks over first.** Three-way merge `scripts/browser-path-check.ts` (base `ANDROID140`, theirs `ANDROID`, ours the extension's) with `git merge-file`; copy `names-check.ts`, `glyph-helper-check.ts` and their Vite configs from `ANDROID`; add `check:names` and `check:glyphs` to `package.json`. Drop Android's sections that test deleted modules (biometric, auto-lock, screen security, push).
- [ ] **Step 2: Run them.** `npm run check:browser` — expected: fails to build (missing exports such as `walletFor`, `parseRecipient`).
- [ ] **Step 3: Bring the library over.** Copy as listed; in each copied file replace `localStorage.getItem/setItem/removeItem` with the `storage.ts` functions; resolve what the deleted modules leave behind.
- [ ] **Step 4: Add the durable storage calls and the payment record store,** with these checks in `browser-path-check.ts`: `set` resolves only after the fake area's `set` resolved; `removeIf` leaves a different value in place; `clear` removes only keys with `RECORD_PREFIX`; a rejecting area makes `set` reject.
- [ ] **Step 5: Run** `npm run check:browser && npm run check:names && npm run check:glyphs` — expected: all pass.
- [ ] **Step 6: Commit** "Take the library layer from Android 2.0.1".

### Task 2: Screens, components, styles and the app shell

**Files:**
- Replace from `ANDROID`: `src/components/*`, `src/screens/*` (including `settings/`), `src/styles.css`, except `src/screens/Scan.tsx` (not brought over).
- Rewrite on Android's base: `src/App.tsx`, `src/main.tsx`.
- Rename: `src/screens/settings/NotificationsPage.tsx` becomes `BackgroundPage.tsx`; `SettingsPage` value `"notifications"` becomes `"background"`.
- Create: `public/theme.js`; reference it from `popup.html` as a classic script in `<head>`.
- Test: `scripts/ui-check.ts` with `vite.ui-check.config.ts` (from `ANDROID`), script `check:ui`.

**Interfaces:**
- Consumes: Task 1.
- Produces: `Nav` (in `src/types.ts`) without `allowScreenshots`, `setAllowScreenshots`, `autoLockMs`, `setAutoLockMs`, `push`, `pushBusy`, `setPush`; with `unlockTimeoutMs: number`, `setUnlockTimeoutMs(ms: number): void`, `watchEnabled: boolean`, `setWatchEnabled(enabled: boolean): void`.
- Produces: `App.tsx` keeps Android's session generation counter, navigation stack, names check, arrival pulse and `deleteWallet`; adds session restore on start, `saveSession` after a successful open and after a coin-type switch or passphrase change, `clearSession` in `lock`, `armWatcher` after open, reconnect and switch, and `watch:seen` on mount.

- [ ] **Step 1: Bring `ui-check` over and run it** — expected: build fails.
- [ ] **Step 2: Copy screens, components and styles;** cut the fingerprint, screenshot, scanner and push parts out of `Unlock`, `Onboarding`, `SecurityPage`, `Settings`, `ReviewControls`, `RecipientField`, `Send`, `TokenSend`; point link opening at `openTab.ts`.
- [ ] **Step 3: Security page:** the auto-lock chooser becomes **Stay unlocked** with `UNLOCK_TIMEOUT_OPTIONS` from `session.ts` and the 1.4.0 wording.
- [ ] **Step 4: Background updates page:** the 1.4.0 switch and its privacy text.
- [ ] **Step 5: Re-apply the popup's layout rules** from the 1.4.0 stylesheet (400 × 600 shell, the list as the scroll container) onto the new stylesheet.
- [ ] **Step 6: Write `App.tsx` and `main.tsx`** as described under Interfaces. `TabBar` gets `canScan={false}`.
- [ ] **Step 7: `public/theme.js`:** set `data-theme` on `<html>` from `localStorage["rxd.display.theme"]` when it is `dark` or `light`; nothing else.
- [ ] **Step 8: Replace phone wording** ("this phone", "the app") where it is on screen.
- [ ] **Step 9: Run** `npm run typecheck && npm run check:ui && npm run build` — expected: all pass.
- [ ] **Step 10: Commit** "Take the screens from Android 2.0.1 and wire the extension back in".

### Task 3: The extension shell

**Files:**
- Modify: `public/manifest.json` (`content_security_policy.extension_pages`), `scripts/check-csp.mjs`, `scripts/check-extension.mjs`, `src/background.ts` and `src/offscreen.ts` only if the checks require it.
- Test: `scripts/check-extension.mjs`, `scripts/check-csp.mjs`, session and delete checks in `scripts/browser-path-check.ts`.

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: the manifest policy, exactly: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' wss: https://api.coingecko.com https://api.coinpaprika.com https://rxdexplorer.com https://radiantcore.org; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'`.

- [ ] **Step 1: Update `check-extension.mjs`** for the new setup (reveal the phrase, answer the 3-word backup check, passphrase) and add: reload lands on Unlock; three wrong passphrases, reload, the wait is still shown; after Delete wallet `chrome.storage.local` and `chrome.storage.session` are empty and `localStorage` has no `rxd.display.theme`; a remembered unlock with the socket refused lands on Unlock with a reason.
- [ ] **Step 2: Run it** — expected: the new assertions fail or the script cannot get through setup.
- [ ] **Step 3: Add the manifest policy; fix what the checks find.**
- [ ] **Step 4: Update `check-csp.mjs`** to serve the build under the manifest's policy and to expect zero violations through wallet creation and a theme change.
- [ ] **Step 5: Run** `npm run check` — expected: all pass.
- [ ] **Step 6: Commit** "Manifest policy and extension checks for 2.0.1".

### Task 4: App flow checks

**Files:**
- Create: `scripts/flow-check.mjs` from `ANDROID`, script `check:flows`.

**Interfaces:**
- Consumes: the built `dist/popup.html`.
- Produces: a list, printed at the end of the run and copied into the pull request, of Android scenarios left out and why.

- [ ] **Step 1: Port the harness.** Serve `dist/` and open `popup.html`. In place of the fake Android plugins, install a fake `chrome.storage.local` and `chrome.storage.session` (kept across a page reload by the harness) and a fake `chrome.runtime.sendMessage` that records messages.
- [ ] **Step 2: Remove scenarios** for fingerprint, screenshot blocking, the scanner, push, Android Back, auto-lock on pause. Adapt the rest to passphrase confirmation and four tabs.
- [ ] **Step 3: Add extension scenarios:** the payment record is in storage before the broadcast frame is sent; after Lock the remembered unlock is gone and a reload shows Unlock; a reload inside the stay-unlocked time reopens the wallet without a passphrase; a payment still needs the passphrase after such a reopen; `watch:start` carries only an endpoint and script hashes.
- [ ] **Step 4: Run** `npm run build && npm run check:flows` — expected: all pass; fix the app where a scenario shows a real fault.
- [ ] **Step 5: Commit** "App flow checks, ported from Android".

### Task 5: Update test from 1.4.0

**Files:**
- Create: `scripts/check-upgrade.mjs`, script `check:upgrade`.

- [ ] **Step 1: Write it.** Download the `v1.4.0` release zip of this repository, extract it to a temporary folder, load it unpacked, restore the public BIP39 test phrase with a passphrase, set Stay unlocked to Immediately and hide the USD value. Replace the folder's contents with `dist/`, reload the extension, and assert: Unlock is shown; the passphrase opens the wallet; the first receive address is the one 1.4.0 showed; the two settings kept their values.
- [ ] **Step 2: Run** `npm run build && npm run check:upgrade` — expected: pass.
- [ ] **Step 3: Commit** "Update check from 1.4.0".

### Task 6: Version, documents, CI

**Files:**
- Modify: `package.json` (2.0.1), `README.md`, `.github/workflows/extension.yml` (new checks).
- Create: `docs/release-notes-2.0.1.md`.

- [ ] **Step 1: README:** what changed from the Android app (the table), what is not in the extension (scan, Google notifications), the checks, the known limits. Remove what is no longer true ("QR scanning and WAVE names are not implemented").
- [ ] **Step 2: Release notes:** what is new since 1.4.0, the payment faults fixed, the privacy effect of name lookups and "Show my names", tested and not tested.
- [ ] **Step 3: CI** runs `check:names`, `check:glyphs`, `check:ui`, `check:flows`.
- [ ] **Step 4: Run** `npm run check` — expected: pass.
- [ ] **Step 5: Commit** "Version 2.0.1, README and release notes".

### Task 7: Whole-branch review

- [ ] **Step 1:** A fresh reviewer compares the branch with `ANDROID` file by file: every difference in a shared file must be one the spec allows.
- [ ] **Step 2:** A second fresh reviewer reads the extension-only code paths: remembered unlock, lock, delete, payment record, the manifest.
- [ ] **Step 3:** One fix round, then every check again.
