# Lumen RXD Wallet extension 2.0.1

Synced with the Android wallet's 2.0.1 release, from 1.4.0. The wallet,
signing, token, chain-check and name code and the screens are the same
TypeScript as `birnie247/radiant-wallet-android`. What differs is only what a
browser extension has no equivalent for.

> **Update if you send RXD.** In 1.4.0 and earlier:
>
> - sending to an address starting with `3` destroyed the money;
> - typing `0,5` sent 5 RXD;
> - the Fast fee and Max never worked.

Your wallet stays: same storage, same passphrase, same recovery phrase.

## New

- **A new look.** A bar at the bottom: Home, Tokens, Activity and Settings. Home
  is built around the balance, on a line that is lit only while the chain is
  verified. The words under it say where the chain check stands; press them for
  the details and **Refresh**.
- **Sending takes three steps,** for RXD and for tokens: **Who**, **How much**,
  **Review**. The review shows what the signed transaction pays and asks for
  your passphrase, as before.
- **Pay a `.rxd` name.** Type a name such as `alice.rxd` in To. The wallet asks
  two servers, `rxdexplorer.com` and `radiantcore.org`. If both give the same
  address, the name is paid like any address. If only one answers, the wallet
  warns you and asks you to confirm the address. If they disagree, it refuses.
  Names of 1 to 63 letters, digits or hyphens work, two-character names
  included.
- **Your own names.** Home shows how many names pay this wallet, and Receive
  lists them. See **Privacy** below.
- **Activity** has its own tab, with your newest 25 transactions.
- **Settings** is seven pages: Wallet, Network, Security, Display, Background
  updates, Names and About. **Funds by address** has moved to Receive.
- **Theme:** System, Dark or Light, under Display.
- **Hide balance.** Press the balance on Home, or use the switch under Display.
- **Change passphrase,** under Security. Your recovery phrase and addresses stay
  the same.
- **Restore with a BIP39 passphrase or an account number.** Wallets made with
  either used to look empty.
- **Backup check.** Creating a wallet asks for three words of the new recovery
  phrase before it is saved.
- **Wrong-passphrase wait.** After three wrong passphrases, each further try
  waits 30 seconds, doubling up to 15 minutes. Closing the popup does not reset
  it.
- When a payment arrives while the popup is open, the line on Home pulses once.

## Fixed

**Payments**
- An address starting with `3` is refused.
- A comma is the decimal point: `0,5` is 0.5 RXD. Thousands separators are
  refused.
- The Fast fee and Max work. Change no longer disappears after 200 sends.
- A payment whose answer was lost is remembered. Its transaction ID is stored
  before the payment is sent, so closing the popup right after does not lose
  it. The next review asks the server about it before anything new is built.

**Tokens**
- Token amounts were scaled by 10^8. They are now whole base units.
- A token send from several addresses signs each input with its own key.
- Tokens are read from their own transactions, so a server cannot invent one.
- Amounts below 1,000 units can be sent.
- Tokens sent to a fresh address now appear.

**Locking**
- Locking ends everything the session was doing, server connections included.
  A refresh still running can no longer undo a lock.
- Choosing **Stay unlocked: Immediately** takes effect at once.
- **Delete wallet** removes everything the extension stored.
- When a token arrives at a fresh address while the popup is closed, the toolbar
  badge now lights.
- An error after the wallet has opened no longer replaces it with a start-up
  report.
- The token cache can no longer fill the extension's storage. A wallet or a new
  passphrase that Chrome could not store is reported, not shown as saved.
- Setup can no longer write over a wallet that is already stored.

**Chain check**
- The header check runs batch by batch, refuses an impossible tip and starts
  from a checkpoint at block 491,896.
- A failed request during a scan is an error, not "no money here".
- Live updates cover every address.

**Extension**
- The manifest now states a Content-Security-Policy: scripts, styles and fonts
  from the extension only, and connections only to `wss:` servers, the two
  price services and the two name servers.

## Not in the extension

- **Scanning a QR code.** A popup closes when Chrome asks for the camera. Paste
  the address, name or `radiant:` link instead.
- **Payment notifications through Google,** which the Android app has. The
  toolbar badge still lights when your addresses change while Chrome is open
  (Settings → Background updates).
- Fingerprint unlock and screenshot blocking, as before.

## Privacy

- **Name lookups.** A `.rxd` name you type is looked up at `rxdexplorer.com` and
  `radiantcore.org`. Each sees the name, your IP address and the extension's
  ID, which Chrome adds to every request an extension makes. Lookups happen
  only when you enter a name, and for each name **Show my names** finds. To
  stop them, press **Turn off name lookups** in Settings → Names.
- **Show my names.** With it on, after unlocking and again as the wallet
  refreshes, the wallet sends its used addresses and its current receive
  address, at most 100, to `rxdexplorer.com`, so that server sees those
  addresses together. It is on by default while the wallet uses the default
  server, `rxdexplorer.com`, which already sees them. It is off while the wallet
  uses another operator's server, until you turn it on. The list of names is
  not stored.
- **Unchanged:** the server you chose sees your IP address and your addresses;
  one server of another operator is asked for the chain tip; the USD price comes
  from CoinGecko, with CoinPaprika as fallback, unless you hide it.
- No new permission. The extension still has `storage` and `offscreen` only.

## Tested, and not tested

- **Tested by automated checks:** the type check; 715 module checks; the built
  popup under the manifest's policy; the extension loaded in a real Chrome
  (setup, reopening, the wrong-passphrase wait, deleting the wallet); and 1,006
  app flow checks against simulated servers, which is the Android app's suite
  without the scenarios for phone-only features.
- **Tested, updating:** a wallet made in extension 1.4.0, then this build loaded
  over it from the same folder. The same passphrase opened it, with the same
  recovery phrase and receive address, and the settings changed in 1.4.0 were
  kept.
- **Tested by hand,** on a development page against the live servers, with the
  public BIP39 test phrase: the balance, the chain check, Activity, Tokens, Send
  up to the review, a `.rxd` name lookup, every page of Settings and both
  themes. Nothing was sent.
- **Not tested:** a real payment or token transfer from this build; the popup
  opened from the toolbar in an ordinary Chrome window; a wallet that holds a
  `.rxd` name.

## Install

1. Download and extract the zip below.
2. Open `chrome://extensions` and enable **Developer mode**.
3. **Load unpacked** → select the extracted folder.

**To update from 1.4.0,** have your recovery phrase at hand, then extract over
the folder you loaded before and press the reload arrow on the extension's card.
Chrome ties an unpacked extension's storage to its folder: loaded from a
different folder, this is a new, empty extension, and your wallet stays in the
old one until you remove it.

Requires Chrome 116+.

## Before you trust it

Unaudited software handling real money. Mainnet only. Start small.

- **Balances** come from a single server, which cannot steal but can misreport
  them.
- **The chain check** covers headers, linkage from a checkpoint and merkle
  proofs, but not the per-block difficulty rule.
- **Names** are checked against a second operator, not proven on the chain.
