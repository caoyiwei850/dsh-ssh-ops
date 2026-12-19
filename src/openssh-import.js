import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const SSH_IMPORT_LIMIT = 500;

/**
 * ProxyCommand is an arbitrary shell command; OpenSSH has no proxy directive of
 * its own, so importing "the proxy from ssh config" can only be a best-effort
 * parse of the standard idioms. Only shapes whose meaning is unambiguous are
 * accepted; anything else stays unsupported instead of being guessed, and the
 * command is NEVER executed.
 *
 * Recognised (the two forms every guide shows for a SOCKS5 / HTTP CONNECT
 * proxy, plus their option-order and toolbox variants):
 *   nc -X 5 -x HOST:PORT %h %p              socks5
 *   nc -X connect -x HOST:PORT %h %p        http
 *   ncat --proxy HOST:PORT --proxy-type socks5 %h %p
 *   ncat --proxy HOST:PORT --proxy-type http %h %p
 *   connect -S HOST:PORT %h %p              socks5
 *   connect -H HOST:PORT %h %p              http
 *   corkscrew HOST PORT %h %p               http
 */
export function parseProxyCommand(command) {
  if (typeof command !== "string") return null;
  const tokens = tokenizeProxyCommand(command);
  if (tokens === null || tokens.length < 4) return null;
  // Every accepted form substitutes the target last: `%h %p`.
  if (tokens[tokens.length - 2] !== "%h" || tokens[tokens.length - 1] !== "%p") return null;
  const argv = tokens.slice(0, -2);
  const tool = argv[0].split(/[\\/]/).pop().toLowerCase();
  // Credentials embedded in the proxy address are deliberately not imported:
  // they would land in the saved record and in every backup. Ask the operator.
  if (argv.some((token) => token.includes("@") && token.includes(":"))) return null;

  if (tool === "nc" || tool === "netcat") return parseNetcatCommand(argv);
  if (tool === "ncat") return parseNcatCommand(argv);
  if (tool === "connect") return parseConnectCommand(argv);
  if (tool === "corkscrew") return parseCorkscrewCommand(argv);
  return null;
}

function parseNetcatCommand(argv) {
  let protocol = null;
  let endpoint = null;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-X") {
      const value = argv[++index];
      if (value === "5") protocol = "socks5";
      else if (value === "connect") protocol = "http";
      else return null;
    } else if (token === "-x") {
      endpoint = hostPort(argv[++index]);
    } else {
      return null; // unknown flag: not one of the standard shapes
    }
  }
  return protocol === null || endpoint === null
    ? null
    : { type: protocol, host: endpoint.host, port: endpoint.port };
}

function parseNcatCommand(argv) {
  let endpoint = null;
  let protocol = null;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--proxy") {
      endpoint = hostPort(argv[++index]);
    } else if (token === "--proxy-type") {
      const value = argv[++index];
      if (value === "socks5") protocol = "socks5";
      else if (value === "http") protocol = "http";
      else return null;
    } else {
      return null;
    }
  }
  return protocol === null || endpoint === null
    ? null
    : { type: protocol, host: endpoint.host, port: endpoint.port };
}

function parseConnectCommand(argv) {
  let endpoint = null;
  let protocol = null;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-S") {
      protocol = "socks5";
      endpoint = hostPort(argv[++index]);
    } else if (token === "-H") {
      protocol = "http";
      endpoint = hostPort(argv[++index]);
    } else {
      return null;
    }
  }
  return protocol === null || endpoint === null
    ? null
    : { type: protocol, host: endpoint.host, port: endpoint.port };
}

function parseCorkscrewCommand(argv) {
  if (argv.length !== 3) return null;
  const port = Number(argv[2]);
  if (!/^\d{1,5}$/.test(argv[2]) || port < 1 || port > 65535) return null;
  const host = argv[1];
  if (host.length === 0 || host.length > 255 || /[\s:@]/.test(host)) return null;
  return { type: "http", host, port };
}

/** Split a ProxyCommand into arguments; null when the quoting is malformed. */
function tokenizeProxyCommand(command) {
  const tokens = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const character of command) {
    if (character === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(character)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (quoted || !started) return null;
  tokens.push(current);
  return tokens;
}

/** `HOST:PORT`, also accepting `[v6addr]:PORT`; null when not a valid endpoint. */
function hostPort(text) {
  if (typeof text !== "string" || text.length === 0 || text.length > 300) return null;
  let host;
  let portText;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end < 0 || text[end + 1] !== ":") return null;
    host = text.slice(1, end);
    portText = text.slice(end + 2);
  } else {
    const at = text.lastIndexOf(":");
    if (at <= 0) return null;
    host = text.slice(0, at);
    portText = text.slice(at + 1);
    // An unbracketed IPv6 literal is ambiguous in host:port form; the bracket
    // form above is the only spelling accepted.
    if (host.includes(":")) return null;
  }
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  if (host.length === 0 || host.length > 255 || /[\s@\\]/.test(host)) return null;
  return { host, port };
}

const CONFIG_BYTES = 1024 * 1024;

function matcher(pattern) {
  const rule = pattern.toLowerCase();
  return {
    test(value) {
      const name = value.toLowerCase();
      let at = 0;
      let next = 0;
      let star = -1;
      let retry = 0;
      while (at < name.length) {
        if (rule[next] === "*") {
          star = next++;
          retry = at;
        } else if (rule[next] === "?" || rule[next] === name[at]) {
          at++;
          next++;
        } else if (star !== -1) {
          next = star + 1;
          at = ++retry;
        } else {
          return false;
        }
      }
      return /^\**$/.test(rule.slice(next));
    }
  };
}

async function readConfig(file, state, depth = 0) {
  if (depth > 8 || ++state.files > 128) throw new Error("SSH configuration includes too many files");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  let text;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > state.remaining) throw new Error("SSH configuration exceeds the input limit");
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > info.size) throw new Error("SSH configuration changed while reading");
    state.remaining -= bytesRead;
    text = buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
  let hostSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const option = /^([a-z][a-z0-9]*)\s*(?:=\s*|\s+)(.+)$/i.exec(line);
    if (!option) continue;
    const key = option[1].toLowerCase();
    /** @type {string[]} */
    const args = (option[2].match(/"(?:[^"\\]|\\.)*"|[^\s"#]+|#/g) ?? []);
    const comment = args.indexOf("#");
    if (comment !== -1) args.length = comment;
    const values = args.map((value) => value.replace(/^"(.*)"$/, "$1"));
    if (key === "host") hostSection = true;
    if (key === "match") throw new Error("SSH configurations containing Match are not supported");
    if (key !== "include") {
      if (key === "host") {
        const positive = values.filter((value) => !value.startsWith("!")).map(matcher);
        const negative = values.filter((value) => value.startsWith("!")).map((value) => matcher(value.slice(1)));
        state.options.push({ key, values, matches: (name) => positive.some((rule) => rule.test(name)) && !negative.some((rule) => rule.test(name)) });
      } else {
        state.options.push({ key, values });
      }
      continue;
    }
    if (hostSection) throw new Error("Conditional SSH Include is not supported");
    for (const value of values) {
      const path = resolve(state.directory, value.replace(/^~[/\\]/, state.home + "/"));
      const folder = dirname(path);
      const pattern = basename(path);
      if (/[*?[\]]/.test(folder) || /[[\]]/.test(pattern)) throw new Error("Unsupported SSH Include pattern");
      const paths = /[*?]/.test(pattern)
        ? (await readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; }))
          .filter((name) => (!name.startsWith(".") || pattern.startsWith(".")) && matcher(pattern).test(name)).sort().map((name) => join(folder, name))
        : [path];
      for (const included of paths) {
        state.options.push({ key: "include-start", values: [] });
        try { await readConfig(included, state, depth + 1); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        state.options.push({ key: "include-end", values: [] });
      }
    }
  }
}

export async function scanOpenSshConfig({ home = homedir(), username = userInfo().username } = {}) {
  const directory = join(home, ".ssh");
  const state = { home, directory, files: 0, remaining: CONFIG_BYTES, options: [] };
  try { await readConfig(join(directory, "config"), state); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }

  const aliases = new Map();
  for (const { key, values } of state.options) {
    if (key !== "host") continue;
    for (const name of values) {
      if (/^[\w.:@-]{1,120}$/.test(name) && !aliases.has(name.toLowerCase())) aliases.set(name.toLowerCase(), name);
    }
  }
  if (aliases.size > SSH_IMPORT_LIMIT) throw new Error("SSH configuration contains more than 500 hosts");

  return [...aliases.values()].map((name) => {
    const settings = new Map();
    let active = true;
    const includeScopes = [];
    for (const { key, values, matches } of state.options) {
      if (key === "include-start") {
        includeScopes.push(active);
      } else if (key === "include-end") {
        active = includeScopes.pop();
      } else if (key === "host") {
        active = matches(name);
      } else if (active && values.length && !settings.has(key)) {
        // OpenSSH takes the first of these mutually exclusive options,
        // including an explicit "none" or an inherited Host * setting.
        if ((key === "proxyjump" && settings.has("proxycommand")) ||
            (key === "proxycommand" && settings.has("proxyjump"))) continue;
        // ProxyCommand is a whole command line, not a single value: joining the
        // tokens is what the proxy parser needs. Every other option is
        // single-valued (OpenSSH: first obtained value wins).
        settings.set(key, key === "proxycommand" ? values.join(" ") : values[0]);
      }
    }

    const host = (settings.get("hostname") ?? name).replaceAll("%h", name);
    const user = settings.get("user") ?? username;
    const rawPort = settings.get("port") ?? "22";
    const port = /^\d+$/.test(rawPort) ? Number(rawPort) : 0;
    const validPort = Number.isInteger(port) && port >= 1 && port <= 65535;
    const jump = settings.get("proxyjump") ?? "none";
    const hops = jump.toLowerCase() === "none" ? [] : jump.split(",");
    const proxyCommand = settings.get("proxycommand");
    // `ProxyCommand none` is the documented way to disable it; only a real
    // command is parsed, and only the standard shapes are recognised.
    const proxy = proxyCommand !== undefined && proxyCommand.toLowerCase() !== "none"
      ? parseProxyCommand(proxyCommand)
      : null;
    const issues = [];
    if (!host || host.length > 255 || /[%\s]/.test(host)) issues.push("HostName");
    if (!user || user.length > 128 || /[%\s]/.test(user)) issues.push("User");
    if (!validPort) issues.push("Port");
    if (proxyCommand !== undefined && proxyCommand.toLowerCase() !== "none" && proxy === null) issues.push("ProxyCommand");
    if (settings.get("canonicalizehostname") && settings.get("canonicalizehostname").toLowerCase() !== "no") issues.push("CanonicalizeHostname");
    if (hops.length > 8 || hops.some((hop) => !/^[\w.-]+$/.test(hop))) issues.push("ProxyJump");
    return { name, host, username: user, port: validPort ? port : 22, hops, issues, unsupported: issues.length > 0, authKind: settings.has("identityfile") ? "key" : "password", ...(proxy === null ? {} : { proxy }) };
  });
}
