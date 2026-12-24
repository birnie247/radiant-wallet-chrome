# Sync the extension with Android 2.0.1

Date: 2026-12-24. Status: approved by the owner ("New look, run with it").

## Intent

The extension matches the Android wallet at 1.4.0. Android is at 2.0.1. The
extension therefore still has the payment faults 1.5.0 fixed (a `3…` address
destroys the money, `0,5` sends 5 RXD, Fast/Priority fees and Max do not work,
token amounts are scaled wrongly) and none of what came after. This brings it
back in step, as it was at 1.4.0, with the 2.0 look.

## Goals

- Every fix and feature of Android 1.5.0, 1.6.0, 1.7.0, 2.0.0 and 2.0.1 that a
  browser extension can have.
- The extension is numbered 2.0.1.
- A wallet stored by extension 1.4.0 opens after the update with the same
  passphrase: same storage keys, same vault format.
- The shared code stays close to Android's, so the next sync is small.

## Not in this change

- **QR scanning.** A popup closes when Chrome asks for the camera. The bottom
  bar has no Scan, which is what Android shows on a device that cannot scan.
- **Payment notifications through Google (1.8.0).** They need a new permission
  and Google's messaging library. The toolbar badge already signals a change
  while Chrome is open.
- **Fingerprint, screenshot blocking, vibration, Android's Back button and
  system bars.** No browser equivalent, as before.
- **Registering, renewing or re-pointing `.rxd` names.** Not in Android either.
- Web Store text and screenshots. They are the owner's and are not in the repo.

## Anti-goals

- A stored wallet that no longer opens, or opens under another address set.
- A new permission, a host permission or a content script.
- Text on screen that promises something a browser cannot do.

## Approaches

1. **Take Android's 2.0.1 source whole and re-apply the browser differences**
   (chosen). The popup is phone-shaped and used the phone's screens at 1.4.0.
   Nearly every shared file was identical then, so the differences are known
   and small. The two code bases stay easy to compare.
2. **Stop at 1.8.0 and keep the old look.** Every fix up to 1.8.0, but the 2.0
   fixes (the payment record, lock handling, the review checks) would have to
   be fitted by hand into screens Android no longer has.
3. **Keep the old screens and port each fix by hand.** The most work and the
   most room for a missed fix in code that moves money.

The owner chose the new look, which settles it for approach 1.

## Design

### What is taken from Android

`src/` at tag `v2.0.1`: the wallet, signing, token, chain-check, name and
history code, the components, the screens and the stylesheet. Dependencies
that are shared are pinned to Android's versions.

### What stays the extension's own

| Part | Android | Extension |
| --- | --- | --- |
| Storage | `localStorage` | the `chrome.storage.local` mirror (`storage.ts`), same keys |
| Staying unlocked | locks when the app is left | **Stay unlocked** for 0 s, 1, 5, 15 or 60 min (`session.ts`); the Security page shows these in place of auto-lock |
| Background | push through Google | the offscreen watcher, the toolbar badge and the public watch list, unchanged |
| Opening links | native plugin | `chrome.tabs`, host allow-list |
| Payment record | native plugin, on disk before the call returns | `chrome.storage.local`; the write is awaited before the broadcast |
| Start-up errors and the theme before first paint | `startup.js` reads `localStorage` | the same `startup.js`; it reads a copy of the theme kept in the popup's `localStorage`, the setting itself being in `chrome.storage.local` |

Phone-only modules are removed, and the places that call them are cut out of
the screens, as at 1.4.0: fingerprint (Unlock, Security, the review's
confirmation), screenshot blocking, the scanner, Google push, vibration,
Android's Back listener and system-bar colours. `back.ts` stays as it is: the
sheets register with it and nothing presses Back.

### Screens

- Bottom bar: Home, Tokens, Activity, Settings.
- Settings pages: Wallet, Network, Security, Display, **Background updates**
  (in the place of Notifications, holding the existing switch), Names, About.
- Send and token Send: Who, How much, Review. Confirmation is the passphrase,
  every time.
- The line on Home pulses when a payment arrives while the popup is open.
- The popup stays 400 × 600.

### Behaviour that needs care here

- **Lock.** Locking ends everything the session was doing (Android's session
  generation counter) and also drops the remembered unlock.
- **Remembered unlock.** It holds the same secrets as before, now including a
  BIP39 passphrase and account where the wallet has them. A coin-type switch
  saves it again. A passphrase change need not: the remembered secrets do not
  hold the vault's passphrase.
- **Wrong-passphrase wait.** Its counter is stored like every other setting, so
  closing the popup does not reset it.
- **Delete wallet.** Removes everything in `chrome.storage.local`, the
  remembered unlock, the watch list (and stops the watcher), the payment
  records and the theme copy.
- **Names.** Lookups go to `rxdexplorer.com` and `radiantcore.org`. Both allow
  any origin, so no host permission is needed. The same two switches and the
  same defaults as Android.
- **Content-Security-Policy.** Android's policy, set in the manifest for
  extension pages: scripts, styles and fonts from the extension, images also
  from `data:`, connections to `wss:`, the two price services and the two name
  servers.

### Checks

- Android's module checks that apply (`check:browser`, `check:glyphs`,
  `check:names`, `check:ui`), with the extension's own storage and session
  checks kept.
- Android's app flow checks, run against the popup page with simulated
  servers, without the scenarios for phone-only features. The ones left out
  are listed in the pull request.
- `check:csp` and `check:extension`, updated for the new setup steps (the
  3-word backup check) and for the manifest's policy.
- An update test: extension 1.4.0 with a wallet, then this build loaded over
  it. The passphrase must unlock the same addresses.

## Left to the builder

- How each screen is cut where a phone-only part is removed.
- Wording where Android's text names a phone ("this phone", "the app").
- Which flow scenarios do not apply.

## Delivery

One pull request on `sync-android-2.0.1`. Nothing is merged, tagged or
released without the owner's word. The README and release notes for 2.0.1 are
part of it.
