#!/usr/bin/env bun
// power: suspend or wake the server through the Raspberry Pi API.
//
// The API key lives in the OS keychain (macOS Keychain, libsecret on Linux).
// POWER_API_KEY in the environment overrides it, for scripts.
// The API URL comes from POWER_API_URL, then ~/.config/power/.env,
// then http://rpi.local:8080.

import { chmod, mkdir, rename, rm, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

declare const __VERSION__: string; // set at build time with --define
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "dev";

const REPO = "Nameless-Monster-Nerd/wake-on-lan";
const TAG_PREFIX = "cli-v";
const CONFIG_DIR = join(homedir(), ".config", "power");
const CONFIG_PATH = join(CONFIG_DIR, ".env");
const UPDATE_STAMP = join(CONFIG_DIR, "last-update-check");
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
const KEYCHAIN = { service: "power-cli", name: "api-key" };
const TIMEOUT_MS = 25_000; // the Pi waits up to 15s for SSH

const HELP = `Usage: power <command>

  on           wake the server (Wake-on-LAN)
  off          suspend the server
  set-url      set or change the Pi API URL
  set-key      set or change the API key (saved in the keychain)
  remove-key   delete the saved API key
  reset        clear the saved URL and key, then ask for both again
  update       update to the latest release now
  version      print the installed version

The URL and key are asked for on first use and saved
(URL in ${CONFIG_PATH}, key in the keychain).
POWER_API_URL and POWER_API_KEY override the saved values.
Updates are checked once a day after on/off. POWER_NO_UPDATE=1 turns that off.`;

class CliError extends Error {}

// ---------- settings ----------

const DEFAULT_URL = "http://rpi.local:8080";
const URL_LINE = /^\s*POWER_API_URL\s*=/;

async function configLines(): Promise<string[]> {
  const file = Bun.file(CONFIG_PATH);
  return (await file.exists()) ? (await file.text()).split("\n") : [];
}

async function savedURL(): Promise<string | undefined> {
  const line = (await configLines()).findLast((l) => URL_LINE.test(l));
  const value = line?.replace(URL_LINE, "").trim().replace(/^(['"])(.*)\1$/, "$2");
  return value || undefined;
}

// Accepts "192.168.1.50:8080", "rpi.local:8080/" or a full URL.
function normalizeURL(input: string): string {
  const raw = /^https?:\/\//i.test(input.trim()) ? input.trim() : `http://${input.trim()}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError(`"${input}" is not a valid URL`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

// Any HTTP answer means the API is there (it replies 401 to an empty key).
async function reachable(url: string): Promise<boolean> {
  try {
    await fetch(`${url}/power/check`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

// Rewrites the config file with the URL set (or removed when url is undefined).
async function saveURL(url: string | undefined): Promise<void> {
  const kept = (await configLines()).filter((l) => !URL_LINE.test(l) && l.trim() !== "");
  if (url) kept.push(`POWER_API_URL=${url}`);
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await Bun.write(CONFIG_PATH, kept.length ? `${kept.join("\n")}\n` : "");
}

async function promptAndSaveURL(): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("run `power set-url` in a terminal");
  const current = (await savedURL()) ?? DEFAULT_URL;
  const answer = (await readLine(`Pi API URL [${current}]: `)).trim();
  const url = normalizeURL(answer || current);

  if (!(await reachable(url))) {
    console.error(`power: warning: could not reach ${url}; saving it anyway`);
  }
  await saveURL(url);
  console.error(`✓ API URL saved: ${url}`);
  return url;
}

async function apiURL(): Promise<string> {
  if (process.env.POWER_API_URL) return normalizeURL(process.env.POWER_API_URL);
  const saved = await savedURL();
  if (saved) return normalizeURL(saved);
  if (!process.stdin.isTTY) return DEFAULT_URL; // scripts: don't block on a prompt
  console.error("No Pi API URL saved yet.");
  return promptAndSaveURL();
}

// ---------- API ----------

type Result = { status: number; body: string };

async function call(url: string, key: string, path: string): Promise<Result> {
  try {
    const res = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: res.status, body: (await res.text()).trim() };
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "unreachable";
    throw new CliError(`could not reach ${url} (${reason})`);
  }
}

// Asks the Pi whether a key is valid, without changing the server's power state.
// "/power/check" is not a real state: a valid key gets 400, a wrong one 401.
async function keyIsValid(url: string, key: string): Promise<boolean> {
  return (await call(url, key, "/power/check")).status !== 401;
}

// ---------- key storage ----------
// On macOS the key goes through Apple's `security` tool, so the Keychain item
// belongs to that tool and stays readable after `power` updates itself.
// Elsewhere Bun.secrets uses the system keyring (libsecret).

const isMac = process.platform === "darwin";

async function run(cmd: string[], stdin?: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (stdin !== undefined && proc.stdin) {
    proc.stdin.write(stdin);
    await proc.stdin.end();
  }
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
}

const keychainArgs = ["-s", KEYCHAIN.service, "-a", KEYCHAIN.name];

async function loadKey(): Promise<string | null> {
  if (!isMac) return Bun.secrets.get(KEYCHAIN);
  const { code, out } = await run(["/usr/bin/security", "find-generic-password", ...keychainArgs, "-w"]);
  return code === 0 ? out.replace(/\n$/, "") || null : null;
}

async function storeKey(key: string): Promise<void> {
  if (!isMac) return Bun.secrets.set({ ...KEYCHAIN, value: key });
  // Sent on stdin (interactive mode) so the key never appears in the process list.
  const line = `add-generic-password -U -s ${KEYCHAIN.service} -a ${KEYCHAIN.name} -w "${key}"\n`;
  await run(["/usr/bin/security", "-i"], line);
  if ((await loadKey()) !== key) throw new CliError("could not save the key to the Keychain");
}

async function deleteKey(): Promise<boolean> {
  if (!isMac) return Bun.secrets.delete(KEYCHAIN);
  return (await run(["/usr/bin/security", "delete-generic-password", ...keychainArgs])).code === 0;
}

function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("no API key saved; run `power set-key` in a terminal");
  return readLine(prompt, true);
}

// Reads one line from the terminal in raw mode; hidden input is not echoed.
function readLine(prompt: string, hidden = false): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise((resolve, reject) => {
    let value = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      err ? reject(err) : resolve(value);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new CliError("cancelled")); // Ctrl-C
        if (ch === "\u007f" || ch === "\b") {
          if (value && !hidden) process.stderr.write("\b \b");
          value = value.slice(0, -1); // Backspace
        } else if (ch >= " ") {
          value += ch;
          if (!hidden) process.stderr.write(ch);
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function promptAndSaveKey(url: string): Promise<string> {
  const key = (await readHidden("API key (input hidden): ")).trim();
  if (!key) throw new CliError("no key entered");
  if (/[\s"\\]/.test(key)) throw new CliError("the key must not contain spaces, quotes or backslashes");

  try {
    if (!(await keyIsValid(url, key))) throw new CliError("the Pi rejected that key; nothing saved");
  } catch (err) {
    if (!(err instanceof CliError) || err.message.startsWith("the Pi rejected")) throw err;
    console.error(`power: warning: ${err.message}; saving the key without checking it`);
  }

  await storeKey(key);
  console.error("✓ key saved to the keychain");
  return key;
}

async function getKey(url: string): Promise<string> {
  if (process.env.POWER_API_KEY) return process.env.POWER_API_KEY;
  const saved = await loadKey();
  if (saved) return saved;
  console.error("No API key saved yet. Enter the API_KEY from the Pi's .env.");
  return promptAndSaveKey(url);
}

// ---------- self-update ----------

function newer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

function assetName(): string {
  const os = { darwin: "darwin", linux: "linux" }[process.platform as string];
  const arch = { arm64: "arm64", x64: "x64" }[process.arch as string];
  if (!os || !arch) throw new CliError(`no release for ${process.platform}/${process.arch}`);
  return `power-${os}-${arch}`;
}

async function latestRelease(): Promise<{ version: string; tag: string } | null> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "power-cli" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new CliError(`GitHub returned ${res.status}`);
  const releases = (await res.json()) as { tag_name: string; draft: boolean; prerelease: boolean }[];
  const versions = releases
    .filter((r) => !r.draft && !r.prerelease && r.tag_name.startsWith(TAG_PREFIX))
    .map((r) => ({ tag: r.tag_name, version: r.tag_name.slice(TAG_PREFIX.length) }));
  return versions.reduce<(typeof versions)[number] | null>(
    (best, r) => (!best || newer(r.version, best.version) ? r : best),
    null,
  );
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new CliError(`download failed: ${res.status} ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

// Returns true when a newer version was installed.
async function update(verbose: boolean): Promise<boolean> {
  if (VERSION === "dev") {
    if (verbose) console.log("development build; install a release to get updates");
    return false;
  }

  const latest = await latestRelease();
  if (!latest || !newer(latest.version, VERSION)) {
    if (verbose) console.log(`power ${VERSION} is up to date`);
    return false;
  }

  const name = assetName();
  const base = `https://github.com/${REPO}/releases/download/${latest.tag}`;
  const [binary, sums] = await Promise.all([
    download(`${base}/${name}`),
    download(`${base}/SHA256SUMS`).then((b) => new TextDecoder().decode(b)),
  ]);

  const expected = sums
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find(([, file]) => file?.replace(/^\*/, "") === name)?.[0];
  const actual = new Bun.CryptoHasher("sha256").update(binary).digest("hex");
  if (!expected || expected !== actual) throw new CliError("update checksum mismatch; not installed");

  // Write next to the current binary, then rename over it in one step.
  const target = await realpath(process.execPath);
  const temp = `${target}.update-${process.pid}`;
  try {
    await Bun.write(temp, binary);
    await chmod(temp, 0o755);
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true });
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new CliError(`no permission to update ${dirname(target)}; re-run the installer`);
    }
    throw err;
  }

  console.error(`✓ power updated ${VERSION} → ${latest.version}`);
  return true;
}

// Daily background check after on/off. Never fails the command itself.
async function autoUpdate(): Promise<void> {
  if (VERSION === "dev" || process.env.POWER_NO_UPDATE) return;
  try {
    const stamp = Bun.file(UPDATE_STAMP);
    if ((await stamp.exists()) && Date.now() - stamp.lastModified < UPDATE_EVERY_MS) return;
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    await Bun.write(UPDATE_STAMP, new Date().toISOString());
    await update(false);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`power: update check skipped (${message})`);
  }
}

// ---------- commands ----------

async function power(state: "on" | "off") {
  const url = await apiURL();
  const key = await getKey(url);
  const { status, body } = await call(url, key, `/power/${state}`);

  if (status === 401) {
    const hint = process.env.POWER_API_KEY ? "check POWER_API_KEY" : "run `power set-key`";
    throw new CliError(`the Pi rejected the key (${hint})`);
  }
  if (status < 200 || status >= 300) throw new CliError(`${status} ${body}`);

  console.log(state === "on" ? "✓ wake signal sent" : "✓ server is suspending");
  await autoUpdate();
}

async function main() {
  const [command, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new CliError(`unexpected argument "${extra[0]}"\n\n${HELP}`);

  switch (command) {
    case "on":
    case "off":
      return power(command);
    case "set-url":
      await promptAndSaveURL();
      return;
    case "set-key":
      await promptAndSaveKey(await apiURL());
      return;
    case "remove-key":
      console.log((await deleteKey()) ? "✓ key removed from the keychain" : "no key was saved");
      return;
    case "reset": {
      await saveURL(undefined);
      await deleteKey();
      console.error("✓ cleared the saved API URL and key");
      if (!process.stdin.isTTY) return; // scripts: just clear
      await promptAndSaveKey(await promptAndSaveURL());
      return;
    }
    case "update":
      await update(true);
      return;
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return;
    default:
      console.error(command ? `power: unknown command "${command}"\n\n${HELP}` : HELP);
      process.exit(1);
  }
}

try {
  await main();
} catch (err) {
  console.error(`power: ${err instanceof CliError ? err.message : String(err)}`);
  process.exit(1);
}
