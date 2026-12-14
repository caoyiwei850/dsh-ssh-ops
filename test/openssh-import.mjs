import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseProxyCommand, scanOpenSshConfig } from "../src/openssh-import.js";
import SshOpsService from "../src/index.js";
import { openSshImportRequestSchema, openSshImportResultSchema } from "../src/schemas.js";

test("OpenSSH import previews inherited settings, keeps all jumps and skips duplicates on retry", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-openssh-"));
  const envKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[envKey];
  process.env[envKey] = home;
  t.after(async () => {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
    await rm(home, { recursive: true, force: true });
  });
  const ssh = join(home, ".ssh");
  await mkdir(join(ssh, "conf.d"), { recursive: true });
  await writeFile(join(ssh, "conf.d", "jumps.conf"), "Host a b\n  HostName %h.example.test\n");
  const path = join(ssh, "config");
  const config = [
    "Include conf.d/*.conf",
    "Host app",
    "  ProxyJump a,b",
    "Host orphan",
    "  ProxyJump missing",
    "Host cycle-a",
    "  ProxyJump cycle-b",
    "Host cycle-b",
    "  ProxyJump cycle-a",
    "Host * !orphan",
    "  User deploy",
    "  Port 2222"
  ].join("\n");
  await writeFile(path, config);
  const profiles = new Map();
  const service = {
    requireProfileTable: () => profiles,
    async profileSave(profile) {
      profiles.set(profile.name, profile);
      return { ok: true, value: { profile: { profileId: profile.name } } };
    }
  };
  const call = async (input) => openSshImportResultSchema.parse(await SshOpsService.prototype.openSshImport.call(service, openSshImportRequestSchema.parse(input)));
  const { value: { preview } } = await call({});
  const app = preview.entries.find((entry) => entry.name === "app");
  assert.equal(app.username, "deploy");
  assert.equal(app.port, 2222);
  assert.deepEqual(app.hops, ["a", "b"]);
  const request = { selection: { fingerprint: preview.fingerprint, groupId: null, names: ["app", "a", "b", "orphan", "cycle-a", "cycle-b"] } };
  await writeFile(path, config.replace("2222", "2223"));
  assert.equal((await call(request)).ok, false);
  assert.equal(profiles.size, 0);
  await writeFile(path, config);
  const result = (await call(request)).value.imported;
  assert.equal(result.created, 3);
  assert.deepEqual(result.details, [
    { name: "orphan", reason: "missing", items: ["missing"] },
    { name: "cycle-a", reason: "cycle", items: ["cycle-b"] },
    { name: "cycle-b", reason: "cycle", items: ["cycle-a"] }
  ]);
  assert.deepEqual(profiles.get("app").proxyJump, [{ profileId: "a" }, { profileId: "b" }]);
  assert.equal((await call(request)).value.imported.created, 0);
  assert.equal(profiles.size, 3);

  await writeFile(path, Array.from({ length: 500 }, (_, index) => `Host server-${index}`).join("\n"));
  const entries = await scanOpenSshConfig({ home });
  assert.equal(entries.length, 500);
  assert.ok(openSshImportRequestSchema.safeParse({ selection: { fingerprint: preview.fingerprint, groupId: null, names: entries.map((entry) => entry.name) } }).success);
  await writeFile(path, "Match exec \"never execute this\"\nHost example");
  await assert.rejects(scanOpenSshConfig({ home }), /Match/);
});

// ProxyCommand is an arbitrary shell command, so import only accepts shapes
// whose meaning is unambiguous. Everything else must stay "unsupported" — and
// nothing here may ever execute the command or keep an embedded credential.
test("ProxyCommand: standard SOCKS5/HTTP shapes are recognised", () => {
  const cases = [
    ["nc -X 5 -x 127.0.0.1:1080 %h %p", { type: "socks5", host: "127.0.0.1", port: 1080 }],
    ["nc -X 5 -x proxy.corp:1080 %h %p", { type: "socks5", host: "proxy.corp", port: 1080 }],
    ["nc -x proxy.corp:1080 -X 5 %h %p", { type: "socks5", host: "proxy.corp", port: 1080 }],
    ["nc -X connect -x proxy.corp:8080 %h %p", { type: "http", host: "proxy.corp", port: 8080 }],
    ["/usr/bin/nc -X 5 -x proxy.corp:1080 %h %p", { type: "socks5", host: "proxy.corp", port: 1080 }],
    ["ncat --proxy proxy.corp:1080 --proxy-type socks5 %h %p", { type: "socks5", host: "proxy.corp", port: 1080 }],
    ["ncat --proxy proxy.corp:8080 --proxy-type http %h %p", { type: "http", host: "proxy.corp", port: 8080 }],
    ["connect -S proxy.corp:1080 %h %p", { type: "socks5", host: "proxy.corp", port: 1080 }],
    ["connect -H proxy.corp:8080 %h %p", { type: "http", host: "proxy.corp", port: 8080 }],
    ["corkscrew proxy.corp 8080 %h %p", { type: "http", host: "proxy.corp", port: 8080 }],
    ["nc -X 5 -x [::1]:1080 %h %p", { type: "socks5", host: "::1", port: 1080 }]
  ];
  for (const [command, expected] of cases) {
    assert.deepEqual(parseProxyCommand(command), expected, command);
  }
});

test("ProxyCommand: unknown or unsafe shapes stay unsupported and never leak a secret", () => {
  for (const command of [
    "ssh -W %h:%p jump",                       // equivalent to ProxyJump, not a proxy
    "cloudflared access ssh --hostname %h",     // cannot be mapped
    "/opt/my-wrapper %h %p",                    // arbitrary binary
    "nc -X 5 -x user:secret@proxy:1080 %h %p",  // embedded credential: refuse outright
    "nc -X 5 -x proxy:1080 %h %p 2>/dev/null",  // shell redirection: not a standard shape
    "nc -X 5 -x proxy\\:1080 %h %p",            // escaped colon: a host that could never resolve
    "nc -X 5 -x host with space:1080 %h %p",    // whitespace inside the endpoint
    "nc -X socks4 -x proxy:1080 %h %p",         // unsupported protocol token
    "nc -X 5 %h %p"                             // no proxy endpoint
  ]) {
    assert.equal(parseProxyCommand(command), null, command);
  }
});

test("OpenSSH import carries a recognised proxy and clears the unsupported flag", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-openssh-proxy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ssh = join(home, ".ssh");
  await mkdir(ssh, { recursive: true });
  await writeFile(join(ssh, "config"), [
    "Host proxied",
    "  HostName proxied.example",
    "  User deploy",
    "  ProxyCommand nc -X 5 -x 127.0.0.1:1080 %h %p",
    "Host unsupported",
    "  HostName other.example",
    "  ProxyCommand ssh -W %h:%p jump"
  ].join("\n"));
  const entries = await scanOpenSshConfig({ home });
  const proxied = entries.find((entry) => entry.name === "proxied");
  assert.deepEqual(proxied.proxy, { type: "socks5", host: "127.0.0.1", port: 1080 });
  assert.equal(proxied.unsupported, false);
  assert.deepEqual(proxied.issues, []);
  const other = entries.find((entry) => entry.name === "unsupported");
  assert.equal(other.unsupported, true);
  assert.equal(other.proxy, undefined);
  assert.deepEqual(other.issues, ["ProxyCommand"]);
});

test("the first ProxyJump or ProxyCommand wins, including none", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-openssh-order-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"));
  const command = "ProxyCommand nc -X 5 -x 127.0.0.1:1080 %h %p";
  await writeFile(join(home, ".ssh", "config"), [
    "Host a", "ProxyJump gateway", command,
    "Host b", command, "ProxyJump gateway",
    "Host c", "ProxyJump none", command
  ].join("\n"));
  const [a, b, c] = await scanOpenSshConfig({ home });
  assert.deepEqual(a.hops, ["gateway"]);
  assert.equal(a.proxy, undefined);
  assert.deepEqual(b.hops, []);
  assert.equal(b.proxy.port, 1080);
  assert.equal(c.proxy, undefined);
});
