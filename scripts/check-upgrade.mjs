#!/usr/bin/env node
/**
 * Update check: a wallet made by extension 1.4.0 must open in this build.
 *
 * An unpacked extension keeps its id, and so its storage, for as long as it is
 * loaded from the same folder. So: load 1.4.0 from a folder, create a wallet in
 * it, replace the folder's contents with this build, reload the extension, and
 * require that
 *
 *   • the popup asks for the passphrase rather than offering setup,
 *   • the 1.4.0 passphrase opens the wallet,
 *   • the recovery phrase it reveals is the one 1.4.0 showed,
 *   • the receive address is the one 1.4.0 showed,
 *   • settings changed in 1.4.0 kept their values.
 *
 * 1.4.0 is built from the `v1.4.0` tag of this repository unless `--old <dir>`
 * names a folder that already holds an unpacked 1.4.0 build.
 *
 * Unlocking connects to the default server, so this check needs the network. It
 * is not part of `npm run check` for that reason. Run `npm run build` first.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import WebSocket from "ws";

// `--dist <dir>` checks another build folder, as in check-csp.mjs.
const DIST = resolve(
  process.argv.includes("--dist") ? process.argv[process.argv.indexOf("--dist") + 1] : "dist",
);
const OLD_TAG = "v1.4.0";
const DEBUG_PORT = 9343;
const PASSPHRASE = "upgrade test passphrase";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

const chrome = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chrome) {
  console.error("✗ no Chrome binary found");
  process.exit(1);
}
if (!existsSync(join(DIST, "manifest.json"))) {
  console.error("✗ dist/manifest.json missing — run `npm run build` first");
  process.exit(1);
}
const newVersion = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8")).version;

const work = mkdtempSync(join(tmpdir(), "rxd-ext-upgrade-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** An unpacked 1.4.0 build: the folder given, or one built from the tag. */
function oldBuild() {
  const given = process.argv.indexOf("--old");
  if (given !== -1) return resolve(process.argv[given + 1]);
  const source = join(work, "old-source");
  console.log(`building ${OLD_TAG} from its tag…`);
  execFileSync("git", ["worktree", "add", "--detach", source, OLD_TAG], { stdio: "ignore" });
  try {
    const run = (args) => execFileSync(npm, args, { cwd: source, stdio: "ignore", shell: true });
    run(["ci", "--no-audit", "--no-fund"]);
    run(["run", "build"]);
    const built = join(work, "old-dist");
    cpSync(join(source, "dist"), built, { recursive: true });
    return built;
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", source], { stdio: "ignore" });
  }
}

const OLD = oldBuild();
const oldVersion = JSON.parse(readFileSync(join(OLD, "manifest.json"), "utf8")).version;

/** The folder Chrome loads the extension from, first with 1.4.0 in it. */
const EXT = join(work, "extension");
cpSync(OLD, EXT, { recursive: true });

const profile = join(work, "profile");
const proc = spawn(
  chrome,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--enable-unsafe-extension-debugging",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

let nextId = 1;

async function open(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
  });
  const pending = new Map();
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res) => pending.set(id, res));
  };
  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    const details = res.result?.exceptionDetails;
    if (details) throw new Error(details.exception?.description ?? details.text);
    return res.result?.result?.value;
  };
  return { ws, send, evaluate };
}

async function browser() {
  const version = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();
  return open(version.webSocketDebuggerUrl);
}

/** Open the popup in a tab of its own and return a session on it. */
async function openPopup(id) {
  const url = `chrome-extension://${id}/popup.html`;
  const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${url}`, { method: "PUT" });
  const opened = await res.json();
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
    const live = targets.find((t) => t.id === opened.id);
    if (live?.webSocketDebuggerUrl) {
      const session = await open(live.webSocketDebuggerUrl);
      for (let j = 0; j < 40; j++) {
        if (await session.evaluate(`!!document.querySelector('#root .app')`).catch(() => false)) break;
        await sleep(250);
      }
      return { session, targetId: opened.id };
    }
  }
  throw new Error("the popup did not open");
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok });
  console.log(`  ${ok ? "OK  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
}

/** Helpers every in-page script below starts with. */
const PAGE = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const btn = (t) => Array.from(document.querySelectorAll('button'))
    .find((b) => (b.textContent || '').trim().toLowerCase().includes(t));
  const type = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const until = async (test, tries = 100) => {
    for (let i = 0; i < tries; i++) {
      if (test()) return true;
      await sleep(200);
    }
    return false;
  };`;

let failed = 1;
try {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok) break;
    } catch {
      /* not listening yet */
    }
    await sleep(250);
  }

  // 1. The old version, with a wallet and two settings changed.
  const control = await browser();
  const loaded = await control.send("Extensions.loadUnpacked", { path: EXT });
  if (loaded.error) throw new Error(`loadUnpacked failed: ${loaded.error.message}`);
  const id = loaded.result.id;
  console.log(`extension ${oldVersion} installed as ${id}`);

  const old = await openPopup(id);
  check(`the old popup is ${OLD_TAG}`, (await old.session.evaluate(`chrome.runtime.getManifest().version`)) === oldVersion, oldVersion);

  const made = await old.session.evaluate(`(async () => {
    ${PAGE}
    btn('create a new wallet').click();
    if (!(await until(() => document.querySelector('.seed-word')))) return { error: 'seed never appeared' };
    const words = Array.from(document.querySelectorAll('.seed-word')).map((c) => c.lastChild.textContent.trim());
    document.querySelector('input[type=checkbox]').click();
    await sleep(100);
    btn('continue').click();
    await sleep(300);
    const pw = () => Array.from(document.querySelectorAll('input[type=password]'));
    if (pw().length < 2) return { error: 'passphrase fields missing' };
    type(pw()[0], ${JSON.stringify(PASSPHRASE)});
    await sleep(200);
    type(pw()[1], ${JSON.stringify(PASSPHRASE)});
    await sleep(200);
    btn('create wallet').click();
    let saved = false;
    for (let i = 0; i < 100 && !saved; i++) {
      await sleep(200);
      saved = 'rxd.wallet.vault.v1' in (await chrome.storage.local.get('rxd.wallet.vault.v1'));
    }
    if (!saved) return { error: 'vault never persisted' };
    // The address 1.4.0 hands out, from its Receive screen.
    if (!(await until(() => /total balance/i.test(document.body.innerText), 300))) return { error: 'the old wallet never opened' };
    btn('receive').click();
    if (!(await until(() => document.querySelector('.address-box')))) return { error: 'no receive address in the old version' };
    const address = document.querySelector('.address-box').textContent.trim();
    // As Settings in 1.4.0 stores them: lock immediately, and no USD value.
    await chrome.storage.local.set({ 'rxd.session.timeoutMs': '0', 'rxd.fiat.enabled': '0' });
    await chrome.storage.session.clear();
    return { words, address };
  })()`);
  check(`a wallet was created in ${oldVersion}`, Array.isArray(made?.words) && made.words.length === 12, made?.error ?? "");
  if (!made?.words) throw new Error("no wallet to update");
  old.session.ws.close();
  await control.send("Target.closeTarget", { targetId: old.targetId });

  // 2. This build over it: same folder, so the same id and the same storage.
  for (const entry of readdirSync(EXT)) rmSync(join(EXT, entry), { recursive: true, force: true });
  cpSync(DIST, EXT, { recursive: true });
  const reloaded = await control.send("Extensions.loadUnpacked", { path: EXT });
  if (reloaded.error) throw new Error(`reload failed: ${reloaded.error.message}`);
  check("the update keeps the extension's id", reloaded.result.id === id, reloaded.result.id);
  await sleep(1500);

  const { session } = await openPopup(id);
  const version = await session.evaluate(`chrome.runtime.getManifest().version`);
  check(`the popup is now ${newVersion}`, version === newVersion && version !== oldVersion, String(version));

  const landed = await session.evaluate(`document.body.innerText.slice(0, 200)`);
  check(
    "the update asks for the passphrase, not for setup",
    /welcome back/i.test(landed) && !/create a new wallet/i.test(landed),
    landed.slice(0, 60).replace(/\n/g, " "),
  );

  const unlocked = await session.evaluate(`(async () => {
    ${PAGE}
    type(document.querySelector('input[type=password]'), ${JSON.stringify(PASSPHRASE)});
    await sleep(100);
    btn('unlock').click();
    const home = await until(() => /total balance/i.test(document.body.innerText), 300);
    return home ? 'home' : document.body.innerText.slice(0, 300);
  })()`);
  check("the 1.4.0 passphrase opens the wallet", unlocked === "home", unlocked === "home" ? "" : String(unlocked).replace(/\n/g, " "));

  const kept = await session.evaluate(`(async () => {
    ${PAGE}
    const back = () => document.querySelector('button[aria-label="Back"]').click();
    btn('receive').click();
    await until(() => document.querySelector('.address-box'));
    const address = (document.querySelector('.address-box') || {}).textContent || '';
    back();
    await until(() => document.querySelector('[data-tab=settings]'));
    document.querySelector('[data-tab=settings]').click();
    await until(() => document.querySelector('[data-page=security]'));

    document.querySelector('[data-page=security]').click();
    await until(() => btn('show recovery phrase'));
    const stay = (document.querySelector('.btn.small.primary') || {}).textContent || '';
    btn('show recovery phrase').click();
    await until(() => document.querySelector('.sheet input[type=password]'));
    type(document.querySelector('.sheet input[type=password]'), ${JSON.stringify(PASSPHRASE)});
    await sleep(100);
    btn('reveal').click();
    await until(() => document.querySelector('.sheet .seed-word'));
    const words = Array.from(document.querySelectorAll('.sheet .seed-word')).map((c) => c.lastChild.textContent.trim());
    btn('close').click();
    await sleep(200);
    back();

    await until(() => document.querySelector('[data-page=display]'));
    document.querySelector('[data-page=display]').click();
    await until(() => btn('usd value'));
    const usd = btn('usd value').textContent.trim();
    return { stay, words, usd, address: address.trim() };
  })()`);
  check(
    "the recovery phrase is the one 1.4.0 showed",
    Array.isArray(kept?.words) && kept.words.join(" ") === made.words.join(" "),
    `${kept?.words?.length ?? 0} words`,
  );
  check(
    "the receive address is the one 1.4.0 showed",
    /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(made.address ?? "") && kept?.address === made.address,
    `${made.address} -> ${kept?.address}`,
  );
  check('"Stay unlocked: Immediately" was kept', kept?.stay === "Immediately", String(kept?.stay));
  check("the hidden USD value was kept", kept?.usd === "Show USD value", String(kept?.usd));

  session.ws.close();
  control.ws.close();
  failed = checks.filter((c) => !c.ok).length;
} catch (e) {
  console.error(`✗ ${e.message}`);
} finally {
  proc.kill();
  await sleep(500);
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* Chrome can hold the profile for a moment on Windows */
  }
}

console.log(failed === 0 ? "\nUPDATE CHECK PASSED" : "\nUPDATE CHECK FAILED");
process.exit(failed === 0 ? 0 : 1);
