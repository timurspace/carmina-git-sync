"use strict";

// Offline regression of the ACTUAL GitSync.pushLocalChanges implementation.
// Local Git history is real; remote fetch/push never contacts GitHub.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const io = fs.promises;
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { test, before, after } = require("node:test");
const { build } = require("esbuild");
const git = require("isomorphic-git");

const author = { name: "Offline test", email: "test@example.invalid" };
const card = "01_Карточки/Тест/058 — Карточка.md";
const index = "90_Индексы/Авторы.md";
const canonicalBase = "90_Индексы/Каталог Carmina.base";
const localBase = "90_Индексы/Каталог Carmina — локальный.base";
const baseConfig = { filters: { and: ['file.inFolder("01_Карточки")'] }, formulas: { sample: "note.author" }, properties: { "note.author": { displayName: "Author" } }, views: [{ name: "All", type: "table", order: ["author", "title"], sort: [{ property: "author", direction: "ASC" }] }] };
const asText = value => JSON.stringify(value, null, 2) + "\n";
const copy = value => JSON.parse(JSON.stringify(value));
const localSort = () => { const v = copy(baseConfig); v.views[0].sort = [{ property: "title", direction: "DESC" }]; return v; };
const outside = ["PROJECT_RULES.md", "tools/validate_corpus.py", "schema/card.schema.json"];
const originals = new Map([
  [card, "id: 058\noriginal card text\n"],
  [index, "# Authors\n"],
  [canonicalBase, asText(baseConfig)],
  [outside[0], "# Rules\n"],
  [outside[1], "print('validator')\n"],
  [outside[2], '{"type":"object"}\n'],
]);
let GitSync, projectCatalog, sameCatalogStructure, sameCatalog, buildPath, remotePushCount = 0;
const realPush = git.push;

before(async () => {
  buildPath = path.join(process.cwd(), "node_modules", ".carmina-push-regression.cjs");
  await build({
    stdin: { contents: 'export { GitSync } from "./src/sync/git-sync"; export * from "./src/sync/local-catalog";', resolveDir: process.cwd(), loader: "ts" },
    outfile: buildPath,
    bundle: true, platform: "node", format: "cjs",
    external: ["isomorphic-git"], logLevel: "silent",
    plugins: [{ name: "no-network-obsidian", setup(b) {
      b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "offline" }));
      b.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
        contents: 'module.exports = { requestUrl() { throw Error("NETWORK FORBIDDEN IN TEST"); } };',
        loader: "js",
      }));
    } }],
  });
  ({ GitSync, projectCatalog, sameCatalogStructure, sameCatalog } = require(buildPath));
  git.push = async (options) => {
    assert.equal(options.force, false);
    remotePushCount++;
    return { ok: true };
  };
});

after(async () => {
  git.push = realPush;
  if (buildPath) await io.rm(buildPath, { force: true });
});

function adapterFor(root) {
  const local = (p) => path.join(root, p);
  const mkdirParent = (p) => io.mkdir(path.dirname(local(p)), { recursive: true });
  return {
    async readBinary(p) {
      const b = await io.readFile(local(p));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async write(p, str) { await mkdirParent(p); await io.writeFile(local(p), str); },
    async writeBinary(p, b) { await mkdirParent(p); await io.writeFile(local(p), Buffer.from(b)); },
    async remove(p) { await io.rm(local(p), { force: true }); },
    async mkdir(p) { await io.mkdir(local(p), { recursive: true }); },
    async list(p) {
      const entries = await io.readdir(local(p), { withFileTypes: true });
      const rel = (name) => p ? p + "/" + name : name;
      return {
        files: entries.filter((e) => e.isFile()).map((e) => rel(e.name)),
        folders: entries.filter((e) => e.isDirectory()).map((e) => rel(e.name)),
      };
    },
    async stat(p) {
      try {
        const s = await io.stat(local(p));
        return { type: s.isFile() ? "file" : "folder", size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    },
  };
}

async function fixture(t, { profile = "carmina-mobile", carminaRepo = false } = {}) {
  const dir = await io.mkdtemp(path.join(os.tmpdir(), "carmina-offline-push-"));
  t.after(() => io.rm(dir, { force: true, recursive: true }));
  await git.init({ fs, dir, defaultBranch: "main" });
  for (const [p, contents] of originals) {
    await io.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await io.writeFile(path.join(dir, p), contents);
    if (p === outside[1]) await io.chmod(path.join(dir, p), 0o755);
    await git.add({ fs, dir, filepath: p });
  }
  const baseline = await git.commit({ fs, dir, author, message: "isolated baseline" });
  // Absent on Android is NOT a canonical deletion.
  if (profile === "carmina-mobile") for (const p of outside) await io.unlink(path.join(dir, p));
  const sync = new GitSync(
    adapterFor(dir), dir, "FAKE-NOT-USED", "offline",
    carminaRepo ? "timurspace" : "test-owner", carminaRepo ? "carmina-et-sententiae" : "test-repo", "main", () => false, profile
  );
  sync.fetchRemote = async () => baseline;
  remotePushCount = 0;
  return { dir, baseline, sync };
}

// Build a newer remote commit in the same real Git object store, then restore
// local HEAD and index to the original commit, just like a phone before Pull.
// No network request is made.
async function remoteEditAhead(dir, baseline, sync, filepath, remoteContent) {
  const file = path.join(dir, filepath);
  await io.writeFile(file, remoteContent);
  await git.add({ fs, dir, filepath });
  const remote = await git.commit({ fs, dir, author, message: "newer GitHub version" });
  await git.writeRef({ fs, dir, ref: "refs/heads/main", value: baseline, force: true });
  await git.resetIndex({ fs, dir, filepath, ref: baseline });
  await io.writeFile(file, originals.get(filepath));
  sync.fetchRemote = async () => remote;
  return remote;
}

async function assertPreservedOutside(dir, before, afterCommit) {
  for (const filepath of outside) {
    const b = await git.readBlob({ fs, dir, oid: before, filepath });
    const a = await git.readBlob({ fs, dir, oid: afterCommit, filepath });
    assert.deepEqual(Buffer.from(a.blob), Buffer.from(b.blob), filepath);
  }
  // Compare the actual Git tree mode; a 100755 -> 100644 change has identical blob OIDs
  // and escaped the original blob-only regression coverage.
  const changedModes = await git.walk({
    fs, dir, trees: [git.TREE({ ref: before }), git.TREE({ ref: afterCommit })],
    map: async (filepath, [a, b]) => {
      if (!outside.includes(filepath)) return;
      return {
        filepath, beforeMode: await a?.mode(), afterMode: await b?.mode(),
      };
    },
  });
  for (const row of changedModes.filter(Boolean)) {
    assert.equal(row.afterMode, row.beforeMode, `unexpected mode change: ${row.filepath}`);
  }
}

test("automatic Pull defers same-path conflict without moving HEAD, and Push remains blocked", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remote = await remoteEditAhead(dir, baseline, sync, card, "id: 058\nGitHub edit\n");
  const local = "id: 058\nAndroid edit\n";
  await io.writeFile(path.join(dir, card), local);

  const automatic = await sync.pullCanonical("auto-keep-local");
  assert.equal(automatic.success, true, JSON.stringify(automatic));
  assert.equal(automatic.changed, false);
  assert.deepEqual(automatic.conflictPaths, [card]);
  assert.match(automatic.message, /Automatic Pull paused/);
  assert.match(automatic.logs.join("\n"), /local branch unchanged/);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), local);

  const push = await sync.pushLocalChanges("unsafe Push should stop");
  assert.equal(push.success, false);
  assert.match(push.message, /GitHub changed/);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
  assert.notEqual(remote, baseline);

  // A manual Pull must present the conflict immediately on its FIRST attempt,
  // even if the app already tried an automatic Pull.
  const manual = await sync.pullCanonical("prompt");
  assert.equal(manual.success, false);
  assert.deepEqual(manual.conflictPaths, [card]);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), local);
});

test("manual Use GitHub resolves the same-path conflict and restores remote content", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remoteText = "id: 058\nGitHub wins\n";
  const remote = await remoteEditAhead(dir, baseline, sync, card, remoteText);
  await io.writeFile(path.join(dir, card), "id: 058\nAndroid edit\n");
  const preview = await sync.pullCanonical("prompt");
  assert.deepEqual(preview.conflictPaths, [card]);

  const result = await sync.pullCanonical("use-github");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), remote);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), remoteText);
  const noOpPush = await sync.pushLocalChanges("should be no-op");
  assert.equal(noOpPush.success, true, JSON.stringify(noOpPush));
  assert.equal(noOpPush.changed, false);
  assert.equal(remotePushCount, 0);
});

test("manual Keep local explicitly resolves conflict and leaves local content to Push", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remote = await remoteEditAhead(dir, baseline, sync, card, "id: 058\nGitHub edit\n");
  const local = "id: 058\nAndroid explicitly retained\n";
  await io.writeFile(path.join(dir, card), local);
  const result = await sync.pullCanonical("keep-local");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), remote);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), local);
  assert.match(result.logs.join("\n"), /KEEP LOCAL/);
  const push = await sync.pushLocalChanges("confirmed mobile version");
  assert.equal(push.success, true, JSON.stringify(push));
  assert.equal(remotePushCount, 1);
  const newHead = await git.resolveRef({ fs, dir, ref: "main" });
  assert.notEqual(newHead, remote);
  const blob = await git.readBlob({ fs, dir, oid: newHead, filepath: card });
  assert.equal(Buffer.from(blob.blob).toString("utf8"), local);
  await assertPreservedOutside(dir, baseline, newHead);
});

test("automatic Pull still applies unrelated remote change without overwriting phone edit", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remoteText = "# New index from GitHub\n";
  const remote = await remoteEditAhead(dir, baseline, sync, index, remoteText);
  const phone = "id: 058\nAndroid edit only\n";
  await io.writeFile(path.join(dir, card), phone);
  const result = await sync.pullCanonical("auto-keep-local");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.changed, true);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), remote);
  assert.equal(await io.readFile(path.join(dir, index), "utf8"), remoteText);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), phone);
  await assertPreservedOutside(dir, baseline, remote);
});

test("automatic Pull applies a clean remote edit immediately on the first run", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remoteText = "id: 058\nUpdated only in GitHub\n";
  const remote = await remoteEditAhead(dir, baseline, sync, card, remoteText);
  const result = await sync.pullCanonical("auto-keep-local");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.changed, true);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), remote);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), remoteText);
  assert.match(result.logs.join("\n"), /UPDATE/);
});

test("staged-only same-path edits also block automatic Pull and later Push", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remote = await remoteEditAhead(dir, baseline, sync, card, "id: 058\nRemote text\n");
  const stagedText = "id: 058\nStaged local text\n";
  await io.writeFile(path.join(dir, card), stagedText);
  await git.add({ fs, dir, filepath: card });
  // The working file matches HEAD again, but index contains unique staged data.
  await io.writeFile(path.join(dir, card), originals.get(card));
  const result = await sync.pullCanonical("auto-keep-local");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.changed, false);
  assert.deepEqual(result.conflictPaths, [card]);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), originals.get(card));
  const staged = await git.walk({
    fs, dir, trees: [git.TREE({ ref: baseline }), git.STAGE()],
    map: async (p, [a, b]) => p === card ? await b?.oid() : undefined,
  });
  const stagedOid = staged.filter(Boolean)[0];
  const expectedStagedOid = await git.hashBlob({ object: stagedText });
  assert.equal(stagedOid, expectedStagedOid.oid);
  const push = await sync.pushLocalChanges("must not lose staged edit");
  assert.equal(push.success, false);
  assert.equal(remotePushCount, 0);
  assert.notEqual(remote, baseline);
});

test("manual cancellation path can safely leave a same-file conflict pending", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remote = await remoteEditAhead(dir, baseline, sync, card, "id: 058\nRemote version\n");
  const local = "id: 058\nPhone version\n";
  await io.writeFile(path.join(dir, card), local);
  const prompt = await sync.pullCanonical("prompt");
  assert.equal(prompt.success, false);
  assert.deepEqual(prompt.conflictPaths, [card]);
  // The UI's Cancel action intentionally does NOT rerun pullCanonical.
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(await io.readFile(path.join(dir, card), "utf8"), local);
  assert.notEqual(remote, baseline);
});

test("mobile Push of one edited card preserves every unmaterialized canonical file", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  await io.writeFile(path.join(dir, card), "id: 058\nedited card text\n");
  const phases = [];
  const result = await sync.pushLocalChanges("single card test", (phase) => phases.push(phase));
  assert.equal(result.success, true, result.error || result.message);
  assert.equal(remotePushCount, 1);
  assert.deepEqual(phases, [
    "Preparing repository",
    "Fetching GitHub",
    "Checking local changes",
    "Staging 1 local change(s)",
    "Verifying staged changes",
    "Creating local commit",
    "Checking outgoing changes",
    "Sending changes to GitHub",
  ]);
  assert.deepEqual(
    result.logs.filter((line) => line.startsWith("phase=")),
    phases.map((phase) => `phase=${phase}`),
  );
  const head = await git.resolveRef({ fs, dir, ref: "main" });
  assert.notEqual(head, baseline);
  assert.deepEqual((await git.listFiles({ fs, dir, ref: head })).sort(), [...originals.keys()].sort());
  await assertPreservedOutside(dir, baseline, head);
  const changed = await git.walk({ fs, dir, trees: [git.TREE({ ref: baseline }), git.TREE({ ref: head })],
    map: async (p, [a, b]) => {
      if (p === "." || (await a?.type()) === "tree" || (await b?.type()) === "tree") return;
      return (await a?.oid()) !== (await b?.oid()) ? p : undefined;
    },
  });
  assert.deepEqual(changed.filter(Boolean), [card]);
});

test("in-profile deletion commits only that deletion, not missing development files", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  await io.unlink(path.join(dir, index));
  const result = await sync.pushLocalChanges("delete index in fixture");
  assert.equal(result.success, true, result.error || result.message);
  assert.equal(remotePushCount, 1);
  const head = await git.resolveRef({ fs, dir, ref: "main" });
  assert.deepEqual((await git.listFiles({ fs, dir, ref: head })).sort(), [...originals.keys()].filter((p) => p !== index).sort());
  await assertPreservedOutside(dir, baseline, head);
});

test("previously staged deletion outside mobile profile blocks Push before commit", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  await git.remove({ fs, dir, filepath: outside[0] });
  await io.writeFile(path.join(dir, card), "edited locally\n");
  const result = await sync.pushLocalChanges("must block");
  assert.equal(result.success, false);
  assert.match(result.message, /staged changes exist outside/);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
});

test("stale out-of-profile mode-only staging is repaired without touching content", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const filepath = outside[1];
  const original = await git.readBlob({ fs, dir, oid: baseline, filepath });
  await git.updateIndex({
    fs, dir, filepath, oid: original.oid, mode: 0o100644,
  });
  await io.writeFile(path.join(dir, card), "edited locally\\n");
  const result = await sync.pushLocalChanges("repair mode-only and push card");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.match(result.logs.join("\\n"), /restored out-of-profile index mode from HEAD/);
  assert.equal(remotePushCount, 1);
  const head = await git.resolveRef({ fs, dir, ref: "main" });
  assert.notEqual(head, baseline);
  await assertPreservedOutside(dir, baseline, head);
});

test("mode-only stale index with no in-profile edits creates no commit or Push", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const filepath = outside[1];
  const original = await git.readBlob({ fs, dir, oid: baseline, filepath });
  await git.updateIndex({ fs, dir, filepath, oid: original.oid, mode: 0o100644 });
  const result = await sync.pushLocalChanges("repair index only");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.changed, false);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
  assert.deepEqual(await sync.outOfProfileTreeChanges(baseline), []);
});

test("out-of-profile content changes are never repaired or pushed", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const filepath = outside[1];
  // Present the file momentarily to let isomorphic-git stage a real content edit.
  await io.writeFile(path.join(dir, filepath), "malicious staged change\\n");
  await git.add({ fs, dir, filepath });
  await io.unlink(path.join(dir, filepath));
  await io.writeFile(path.join(dir, card), "intended mobile edit\\n");
  const result = await sync.pushLocalChanges("must refuse out-of-profile content");
  assert.equal(result.success, false);
  assert.match(result.message, /staged changes exist outside/);
  assert.equal(remotePushCount, 0);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
});

test("already committed mode-only change outside profile cannot be pushed", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const filepath = outside[1];
  const original = await git.readBlob({ fs, dir, oid: baseline, filepath });
  await git.updateIndex({ fs, dir, filepath, oid: original.oid, mode: 0o100644 });
  const wrongLocalCommit = await git.commit({
    fs, dir, author, message: "pre-existing unsafe local mode change",
  });
  assert.notEqual(wrongLocalCommit, baseline);
  const result = await sync.pushLocalChanges("must block prior mode change");
  assert.equal(result.success, false);
  assert.match(result.message, /outgoing Git history changes files outside/);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), wrongLocalCommit);
  assert.equal(remotePushCount, 0);
});

test("remote branch ahead of mobile branch blocks Push without committing", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const remoteFile = "90_Индексы/Remote.md";
  await io.writeFile(path.join(dir, remoteFile), "remote change\n");
  await git.add({ fs, dir, filepath: remoteFile });
  const remote = await git.commit({ fs, dir, author, message: "simulate newer GitHub HEAD" });
  await git.writeRef({ fs, dir, ref: "refs/heads/main", value: baseline, force: true });
  sync.fetchRemote = async () => remote;
  await io.writeFile(path.join(dir, card), "unpublished phone edit\n");
  const result = await sync.pushLocalChanges("must not override remote");
  assert.equal(result.success, false);
  assert.match(result.message, /GitHub changed/);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
});

test("Push progress does not report upload when nothing needs pushing", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const phases = [];
  const result = await sync.pushLocalChanges("no change", (phase) => phases.push(phase));
  assert.equal(result.success, true, result.error || result.message);
  assert.equal(result.changed, false);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
  assert.ok(phases.includes("Fetching GitHub"));
  assert.ok(phases.includes("Verifying staged changes"));
  assert.ok(!phases.includes("Sending changes to GitHub"));
});

test("unmaterialized mobile-excluded files alone do not produce a Push", async (t) => {
  const { dir, baseline, sync } = await fixture(t);
  const result = await sync.pushLocalChanges("nothing to commit");
  assert.equal(result.success, true, result.error || result.message);
  assert.equal(result.changed, false);
  assert.equal(await git.resolveRef({ fs, dir, ref: "main" }), baseline);
  assert.equal(remotePushCount, 0);
});


test("Bases projection retains local sort and receives canonical filters/formulas and new views", () => {
  const local = localSort();
  local.views[0].order = ["note.author", "note.title"]; // Obsidian YAML normalization
  assert.equal(sameCatalogStructure(baseConfig, local), true);
  assert.equal(sameCatalog(baseConfig, local), false);
  const remote = copy(baseConfig);
  remote.formulas.sample = "note.title";
  remote.filters.and.push('file.ext == "md"');
  remote.views.push({ name: "New", type: "table", order: ["author"], sort: [{ property: "author", direction: "ASC" }] });
  const out = projectCatalog(remote, baseConfig, local);
  assert.deepEqual(out.catalog.formulas, remote.formulas);
  assert.deepEqual(out.catalog.filters, remote.filters);
  assert.deepEqual(out.catalog.views[0].sort, local.views[0].sort);
  assert.deepEqual(out.catalog.views[1], remote.views[1]);
  assert.deepEqual(out.droppedSorts, []);
  assert.deepEqual(baseConfig.views[0].sort, [{ property: "author", direction: "ASC" }]);
});

test("unchanged local sort follows new canonical default; explicit removal is preserved", () => {
  const remote = copy(baseConfig);
  remote.views[0].sort = [{ property: "title", direction: "ASC" }];
  assert.deepEqual(projectCatalog(remote, baseConfig, copy(baseConfig)).catalog.views[0].sort, remote.views[0].sort);
  const local = copy(baseConfig);
  delete local.views[0].sort;
  assert.equal(projectCatalog(remote, baseConfig, local).catalog.views[0].sort, undefined);
});

test("structural local edits fail closed, including a changed filter or column order", () => {
  for (const edit of [x => x.filters.and.push("false"), x => x.views[0].order.reverse(), x => x.formulas.sample = "changed"]) {
    const local = localSort();
    edit(local);
    assert.throws(() => projectCatalog(baseConfig, baseConfig, local), /structural edits/);
  }
  const malformed = localSort();
  malformed.views.push(copy(malformed.views[0]));
  assert.throws(() => projectCatalog(baseConfig, baseConfig, malformed), /unique/);
});

test("removed view or sort property falls back to canonical without resurrecting a formula", () => {
  const old = copy(baseConfig);
  old.views[0].order.push("formula.sample");
  const local = copy(old);
  local.views[0].sort = [{ property: "formula.sample", direction: "DESC" }];
  const next = copy(baseConfig);
  delete next.formulas.sample;
  const out = projectCatalog(next, old, local);
  assert.deepEqual(out.catalog.views[0].sort, next.views[0].sort);
  assert.deepEqual(out.droppedSorts, ["All"]);
  next.views[0].name = "Renamed";
  assert.deepEqual(projectCatalog(next, old, local).catalog, next);
});

for (const profile of ["carmina-mobile", "full"]) {
  test(profile + " local catalog sort is ignored by status, Pull and Push", async t => {
    const { dir, baseline, sync } = await fixture(t, { profile, carminaRepo: true });
    const exclude = path.join(dir, ".git", "info", "exclude");
    await io.mkdir(path.dirname(exclude), { recursive: true });
    await io.writeFile(exclude, "# user rule\nkeep-me\n");
    await sync.ensureCatalogIgnored();
    await sync.ensureCatalogIgnored();
    const actual = await io.readFile(exclude, "utf8");
    assert.equal(actual, "# user rule\nkeep-me\n/" + localBase + "\n");
    await io.writeFile(path.join(dir, localBase), asText(localSort()));
    execFileSync("git", ["-C", dir, "check-ignore", "--quiet", "--", localBase]);
    assert.deepEqual(await sync.changedPaths(), []);
    const pull = await sync.pullCanonical("prompt");
    assert.equal(pull.success, true, pull.error);
    const noPush = await sync.pushLocalChanges("should not stage local sort");
    assert.equal(noPush.success, true, noPush.error);
    assert.equal(noPush.changed, false);
    assert.equal(remotePushCount, 0);
    const remote = copy(baseConfig);
    remote.formulas.sample = "note.title";
    const newTip = await remoteEditAhead(dir, baseline, sync, canonicalBase, asText(remote));
    const update = await sync.pullCanonical("prompt");
    assert.equal(update.success, true, update.error);
    assert.equal(await git.resolveRef({fs,dir,ref:"main"}), newTip);
    const snapshot = await sync.catalogSnapshot();
    assert.equal(snapshot.canonical, asText(remote));
    assert.equal(snapshot.working, asText(remote));
    const stored = JSON.parse(await io.readFile(path.join(dir, localBase), "utf8"));
    assert.deepEqual(stored, localSort());
    const updated = projectCatalog(JSON.parse(snapshot.canonical), baseConfig, stored).catalog;
    await io.writeFile(path.join(dir, localBase), asText(updated));
    assert.deepEqual(updated.views[0].sort, localSort().views[0].sort);
    assert.deepEqual(updated.formulas, remote.formulas);
    assert.deepEqual(await sync.changedPaths(), []);
    assert.equal((await git.listFiles({fs,dir})).includes(localBase), false);
  });

  test(profile + " Push refuses manually staged or outgoing local catalog", async t => {
    const {dir, baseline, sync} = await fixture(t, {profile, carminaRepo:true});
    await io.writeFile(path.join(dir, localBase), asText(localSort()));
    // Simulate a legacy client or manual Git staging, before the ignore rule.
    await git.add({fs,dir,filepath:localBase});
    await io.appendFile(path.join(dir,card), "card edit\n");
    const blocked = await sync.pushLocalChanges("must not commit");
    assert.equal(blocked.success, false);
    assert.equal(await git.resolveRef({fs,dir,ref:"main"}), baseline);
    assert.equal(remotePushCount, 0);
    // Even an existing local commit containing the reserved path cannot be pushed.
    const outgoing = await git.commit({fs,dir,author,message:"manual invalid commit"});
    assert.notEqual(outgoing, baseline);
    const blockedAgain = await sync.pushLocalChanges("must not upload");
    assert.equal(blockedAgain.success, false);
    assert.equal(remotePushCount, 0);
    await assert.rejects(() => sync.catalogSnapshot(), /tracked or staged/);
  });
}

test("migration restores original bytes only after local copy saved; concurrent or staged edit is rejected", async t => {
  const {dir, sync} = await fixture(t, {carminaRepo:true});
  const originalPath = path.join(dir,canonicalBase);
  await io.writeFile(originalPath, asText(localSort()));
  const snapshot = await sync.catalogSnapshot();
  assert.equal(snapshot.staged, false);
  assert.equal(snapshot.working, asText(localSort()));
  await sync.ensureCatalogIgnored();
  await io.writeFile(path.join(dir,localBase), asText(localSort()));
  const further = copy(baseConfig); further.views[0].sort[0].direction = "DESC";
  await io.writeFile(originalPath, asText(further));
  await assert.rejects(() => sync.restoreMigratedCatalog(snapshot, asText(localSort())), /changed during migration/);
  assert.equal(await io.readFile(originalPath,"utf8"), asText(further));
  await io.writeFile(originalPath, asText(localSort()));
  await git.add({fs,dir,filepath:canonicalBase});
  await assert.rejects(() => sync.restoreMigratedCatalog(snapshot, asText(localSort())), /changed during migration/);
  assert.equal(await io.readFile(originalPath,"utf8"), asText(localSort()));
  await git.resetIndex({fs,dir,filepath:canonicalBase,ref:"main"});
  // A mode-only staged change must also prevent migration.
  const head = await git.resolveRef({fs,dir,ref:"main"});
  const blob = await git.readBlob({fs,dir,oid:head,filepath:canonicalBase});
  await git.updateIndex({fs,dir,filepath:canonicalBase,oid:blob.oid,mode:0o100755});
  assert.equal((await sync.catalogSnapshot()).staged, true);
  await assert.rejects(() => sync.restoreMigratedCatalog(snapshot, asText(localSort())), /changed during migration/);
  await git.updateIndex({fs,dir,filepath:canonicalBase,oid:blob.oid,mode:0o100644});
  const fresh = await sync.catalogSnapshot();
  await sync.restoreMigratedCatalog(fresh, asText(localSort()));
  assert.equal(await io.readFile(originalPath,"utf8"), asText(baseConfig));
  assert.deepEqual(JSON.parse(await io.readFile(path.join(dir,localBase),"utf8")), localSort());
  assert.deepEqual(await sync.changedPaths(), []);
});
