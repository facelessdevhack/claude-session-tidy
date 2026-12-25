// Checks of the plugin against the real Claude Code, run only when E2E_CLAUDE points at a binary
// (see claude-sandbox.mjs): the manifest is valid (--strict passes too, except from 2.1.336 to 2.1.345, where the bin/ folder is a warning; from 2.1.346 it is a note), the user-only skill stays out of what the model is
// given, /session-tidy:list hands the model exactly the list command, and the plugin's own SessionStart
// hook keeps a kept session.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DAY, ROOT, Transcript, addCompanions } from "./helpers.mjs";
import { CLAUDE, atLeast, fakeApi, runClaude, sandbox, skip } from "./claude-sandbox.mjs";

const fwd = (p) => p.replace(/\\/g, "/");

// Every text block of a request's messages.
const textBlocks = (request) => (request.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [m.content])).map((b) => (typeof b === "string" ? b : (b && b.text) || ""));

test("claude plugin validate accepts the plugin, and --strict does too, except from 2.1.336 to 2.1.345, which fail on the one warning about bin/", { skip: skip(), timeout: 120000 }, () => {
  const sb = sandbox("validate");
  // claude.ai refuses a plugin with files in its bin/ folder (this plugin's command is bin/claude-session-tidy.mjs; Claude Code
  // itself loads it). From 2.1.336 to 2.1.345 `validate` says so as a warning: it still passes ("Validation passed with warnings"),
  // and --strict, which treats a warning as an error, fails on it. It must be that one warning and no other. From 2.1.346 it is a
  // note and both pass. 2.1.335 and earlier say nothing.
  const warns = atLeast(2, 1, 336) && !atLeast(2, 1, 346);
  for (const args of [["plugin", "validate", ROOT], ["plugin", "validate", ROOT, "--strict"]]) {
    const r = spawnSync(CLAUDE, args, { encoding: "utf8", timeout: 100000, env: { ...process.env, CLAUDE_CONFIG_DIR: sb.cfg, HOME: sb.home, USERPROFILE: sb.home }, windowsHide: true });
    const all = r.stdout + r.stderr;
    if (warns) {
      assert.match(r.stdout, /Found 1 warning/, all);
      assert.match(r.stdout, /bin: claude\.ai refuses a plugin with files in its bin\/ folder/, all);
    }
    if (warns && args.includes("--strict")) {
      assert.equal(r.status, 1, all);
      assert.match(r.stdout, /Validation failed \(--strict treats warnings as errors\)/);
      continue;
    }
    assert.equal(r.status, 0, all);
    assert.match(r.stdout, /Validation passed/);
    if (atLeast(2, 1, 346)) {
      assert.match(r.stdout, /Claude Code loads plugins with files in bin\/, but claude\.ai refuses them\./, all);
      assert.doesNotMatch(r.stdout, /Found \d+ warning/, all);
    } else if (!warns) assert.doesNotMatch(r.stdout, /claude\.ai refuses/, all);
  }
});

test("the user-only skill is not in what the model is given; /session-tidy:list hands it the list command, filled in", { skip: skip(), timeout: 120000 }, async () => {
  const sb = sandbox("skill");
  const api = await fakeApi();
  try {
    const plain = await runClaude(sb, api, ["-p", "hello", "--plugin-dir", ROOT, "--output-format", "json"]);
    assert.equal(plain.code, 0, plain.err);
    const asked = JSON.stringify(api.requests[0]);
    assert.ok(!asked.includes("session-tidy"), "nothing of the plugin is in the first request");
    assert.ok(!asked.includes("sessions with size and cleanup date"), "not even the skill's description");

    const slash = await runClaude(sb, api, ["-p", "/session-tidy:list", "--plugin-dir", ROOT, "--output-format", "json"]);
    assert.equal(slash.code, 0, slash.err);
    assert.equal(api.requests.length, 2);
    const skill = textBlocks(api.requests[1]).find((t) => t.startsWith("Base directory for this skill"));
    assert.ok(skill, "the skill text is in the request");
    // Claude Code hands the model the `!` line in one of two forms: as an instruction to run it first (the
    // Windows desktop build 2.1.295, whose shell is PowerShell), or already run, its output pasted in its
    // place (2.1.300 on Linux and macOS). Either way the command was built from the right folders.
    if (/run this first/.test(skill)) {
      assert.ok(skill.includes(`"${fwd(ROOT)}/bin/claude-session-tidy.mjs" list --project "${fwd(sb.work)}" --markdown --limit 15`), `the command, with the plugin folder and the project folder filled in:\n${skill}`);
    } else {
      assert.ok(skill.includes(`**Sessions in ${sb.work}`) || skill.includes(`**Sessions in ${fwd(sb.work)}`), `the output of the command, for the project folder:\n${skill}`);
      assert.match(skill, /\| id \| last activity \| prompts \| size \| kept \| sweep \| title \|/);
    }
    assert.match(skill, /Do nothing until the user agrees/);
    assert.ok(!skill.includes("${CLAUDE_"), "no variable is left unexpanded");
    assert.ok(skill.length < 1200, `${skill.length} characters`);
  } finally { await api.close(); }
});

// Where Claude Code finds no Git Bash, the `!` line runs in the PowerShell tool and only a PowerShell(...) rule pre-approves it. A
// runner and many PCs have Git Bash, so a copy of the skill asks for PowerShell by name.
test("/session-tidy:list runs with no prompt when its line goes to the PowerShell tool", { skip: skip() || (process.platform !== "win32" && "Windows"), timeout: 180000 }, async () => {
  const sb = sandbox("powershell");
  const plug = path.join(sb.root, "plug");
  for (const item of ["bin", "src", "skills", ".claude-plugin", "package.json"]) fs.cpSync(path.join(ROOT, item), path.join(plug, item), { recursive: true });
  const file = path.join(plug, "skills", "list", "SKILL.md");
  const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  fs.writeFileSync(file, text.replace("---\n", "---\nshell: powershell\n"));
  const api = await fakeApi();
  try {
    const r = await runClaude(sb, api, ["-p", "/session-tidy:list", "--plugin-dir", plug, "--output-format", "json"], { env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" } });
    assert.equal(r.code, 0, r.out + r.err);
    const skill = api.requests.flatMap(textBlocks).find((t) => t.startsWith("Base directory for this skill"));
    assert.ok(skill, `the skill reached the model: ${r.out}`);
    assert.match(skill, /\*\*Sessions in |run this first/);
  } finally { await api.close(); }
});

test("the plugin's own hook runs refresh when a session starts, and prints nothing", { skip: skip(), timeout: 240000 }, async () => {
  const sb = sandbox("pluginhook");
  const old = Date.now() - 25 * DAY;
  const id = "77777777-7777-4777-8777-777777777777";
  const t = new Transcript({ id, cwd: sb.work, start: new Date(old - 600000).toISOString() });
  t.prompt("kept session");
  t.say("ok");
  const w = t.write(sb.cfg, { mtime: old });
  const rel = addCompanions(sb.cfg, w.slug, id, { mtime: old });
  assert.equal(sb.tidy(["keep", id]).code, 0);
  for (const f of [w.file, ...rel.map((r) => sb.file(...r.split("/")))]) fs.utimesSync(f, new Date(old), new Date(old));
  const api = await fakeApi();
  try {
    const r = await runClaude(sb, api, ["-p", "say nothing", "--plugin-dir", ROOT, "--output-format", "json"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(Date.now() - fs.statSync(w.file).mtimeMs < 120000, "the hook touched the kept session (25 of its 30 days were used up)");
    assert.ok(Date.now() - fs.statSync(sb.file("projects", w.slug, id, "tool-results", "toolu_01.txt")).mtimeMs < 120000);
    assert.ok(!JSON.stringify(api.requests[0]).includes("refresh"), "nothing of the hook reached the model");
    assert.ok(!fs.existsSync(sb.file("session-tidy", "errors.log")));
  } finally { await api.close(); }
});

test("installed from a marketplace, the plugin's own cost projection is small and its hook costs the model nothing", { skip: skip(), timeout: 240000 }, () => {
  const sb = sandbox("details");
  const mkt = path.join(sb.root, "mkt");
  const dest = path.join(mkt, "plugins", "session-tidy");
  fs.mkdirSync(path.join(mkt, ".claude-plugin"), { recursive: true });
  for (const item of ["bin", "src", "skills", "hooks", ".claude-plugin", "package.json"]) fs.cpSync(path.join(ROOT, item), path.join(dest, item), { recursive: true });
  fs.writeFileSync(path.join(mkt, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "local-test", owner: { name: "test" }, plugins: [{ name: "session-tidy", description: "x", source: "./plugins/session-tidy" }] }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: sb.cfg, HOME: sb.home, USERPROFILE: sb.home, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" };
  for (const k of Object.keys(env)) if (/^(CLAUDE_CODE_|ANTHROPIC_)/.test(k)) delete env[k];
  const claude = (...args) => spawnSync(CLAUDE, args, { encoding: "utf8", timeout: 100000, env, windowsHide: true });
  const added = claude("plugin", "marketplace", "add", mkt);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const installed = claude("plugin", "install", "session-tidy@local-test");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const details = claude("plugin", "details", "session-tidy");
  assert.equal(details.status, 0, details.stdout + details.stderr);
  assert.match(details.stdout, /Skills \(1\)\s+list/);
  assert.match(details.stdout, /Hooks \(1\)\s+SessionStart\s+\(harness-only/, "the hook has no model context cost");
  const always = /Always-on:\s+~(\d+) tok/.exec(details.stdout);
  assert.ok(always && Number(always[1]) < 30, `always-on is ${always && always[1]} tokens`);
});
