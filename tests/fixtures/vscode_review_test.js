// share/vscode/review.js under bare node with a stub `vscode` (run by tests/test_vscode.py). Prints "ok" or throws.
// Drives the commands the way VS Code would and checks what agentbox and git are asked to do.
"use strict";
const assert = require("assert");
const Module = require("module");
const path = require("path");
const cp = require("child_process");

const ext = process.argv[2];
const commands = new Map(), executed = [], contexts = {}, infos = [], warnings = [];
let answer = undefined, typed = undefined, failMark = false;
let treeOpts = null, checkboxHandler = null, contentProvider = null;
class EventEmitter { constructor() { this.event = () => {}; } fire() {} dispose() {} }
class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
class Uri {
  constructor(o) { Object.assign(this, o); }
  static from(o) { return new Uri(o); }
}
const vscode = {
  EventEmitter, TreeItem, Uri,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
  ThemeIcon: class { constructor(id) { this.id = id; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  StatusBarAlignment: { Left: 1 },
  window: {
    createTreeView: (id, opts) => { treeOpts = opts; return { dispose() {}, onDidChangeCheckboxState: fn => { checkboxHandler = fn; } }; },
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    showInformationMessage: (m, ...a) => { infos.push(m); return Promise.resolve(); },
    showErrorMessage: m => { throw new Error(m); },
    showWarningMessage: (m, opts, ...buttons) => { warnings.push([m, opts]); return Promise.resolve(answer); },
    showInputBox: () => Promise.resolve(typed),
    setStatusBarMessage: () => {}, showQuickPick: items => Promise.resolve(items[0]),
  },
  workspace: { registerTextDocumentContentProvider: (s, p) => { contentProvider = p; return { dispose() {} }; } },
  commands: {
    registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
    executeCommand: async (id, ...a) => {
      if (id === "setContext") contexts[a[0]] = a[1]; else executed.push([id, ...a]);
    },
  },
};
const realLoad = Module._load;
Module._load = function (req, ...rest) { return req === "vscode" ? vscode : realLoad.call(this, req, ...rest); };

// git is stubbed: only cat-file with hex ids may run
const gitCalls = [];
cp.execFile = (file, args, opts, cb) => {
  assert.strictEqual(file, "git");
  gitCalls.push(args);
  cb(null, Buffer.from(args.includes("-s") ? "2048\n" : "int main;\n"), Buffer.from(""));
};

const M = require(path.join(ext, "model.js"));
const { registerReview } = require(path.join(ext, "review.js"));
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const file = (p, extra = {}) => ({ path: p, old: null, status: "M", add: 1, del: 1, binary: false, old_blob: B, new_blob: C,
  group: null, mark: null, ...extra });
let files = [file("src/a.c"), file("src/b.c"), file("s/1.wav", { binary: true, group: "binary:.wav" }),
  file("s/2.wav", { binary: true, group: "binary:.wav" })];
let merge = { ok: true, reason: "", ff: true, count: 2 }, merged = false;
const doc = () => JSON.stringify({ profile: "amp", branch: "review/amp-x", workspace: "/ws", tip: A, base: B, error: null, files,
  status: merged ? "merged" : "ready", target: "main", merge });
const runs = [];
async function runAgentbox(args, timeout, input) {
  runs.push({ args, input });
  if (args.includes("--mark")) {
    const req = JSON.parse(input);
    if (failMark) throw Object.assign(new Error("Command failed"), { stderr: "", stdout: JSON.stringify({ error: "could not save marks: denied" }) });
    files = files.map(f => (req.paths.includes(f.path) ? { ...f, mark: req.mark } : f));
    return doc();
  }
  if (args.includes("--files")) return doc();
  if (args.includes("--delete")) return JSON.stringify({ ok: true, msg: "deleted review/amp-x" });
  if (args.includes("--merge")) {
    merged = true;
    merge = { ok: false, reason: "review/amp-x is already in main", ff: false, count: 0 };
    return JSON.stringify({ ok: true, msg: "merged", lines: ["main is now at aaaaaaaaaaaa", "feat"] });
  }
  return JSON.stringify({ profiles: [{ name: "amp", items: [{ kind: "branch", status: "ready", tip: A, branch: "review/amp-x" }] }] });
}
const ctx = { subscriptions: [] };
registerReview(ctx, { runAgentbox, checkName: n => n, nameOf: a => (typeof a === "string" ? a : null), pickProfile: async () => "amp", provider: {} });

(async () => {
  const diffs = () => executed.filter(e => e[0] === "vscode.diff");
  await commands.get("agentbox.reviewFiles")("amp");
  assert.deepStrictEqual(runs.map(r => r.args), [["review", "amp", "--json"], ["review", "amp", "--files", "--json", "--tip", A]]);
  assert.strictEqual(contexts["agentbox.reviewing"], true);
  assert.strictEqual(diffs().length, 1);                     // opens the first unreviewed selected file
  let [, left, right, title] = diffs()[0];
  assert.strictEqual(right.path, "/src/a.c");
  assert.ok(title.includes("(1/2)"), title);                 // the wav group is not selected
  assert.strictEqual(new URLSearchParams(right.query).get("blob"), C);

  // the tree: header, the merge row, two files, one group
  const tree = treeOpts.treeDataProvider;
  let top = tree.getChildren();
  assert.strictEqual(top.length, 5);
  assert.strictEqual(top[1].item.label, "Merge into main…");
  assert.strictEqual(top[1].item.command.command, "agentbox.reviewMerge");
  top = [top[0], ...top.slice(2)];
  assert.strictEqual(top[3].group, "binary:.wav");
  assert.strictEqual(top[3].item.checkboxState, 0);

  // accept from the title bar (VS Code passes the editor's URI): marks a.c, then on to b.c
  await commands.get("agentbox.reviewAccept")(right);
  assert.deepStrictEqual(runs[2].args, ["review", "amp", "--mark", "--tip", A]);
  assert.deepStrictEqual(JSON.parse(runs[2].input), { mark: "accept", paths: ["src/a.c"] });
  assert.ok(!runs[2].args.some(a => a.includes("src/")));    // paths only on stdin
  assert.strictEqual(diffs().at(-1)[2].path, "/src/b.c");

  // check the group: its files join Next; reject the group from the tree
  // the merge row survives a mark (--mark answers with the merge check too)
  assert.strictEqual(tree.getChildren()[1].item.label, "Merge into main…");

  // the title bar acts on the diff it belongs to, not the file opened last: a.c's URI while b.c is current
  await commands.get("agentbox.reviewAccept")(left.path === "/src/a.c" ? left : diffs()[0][2]);
  assert.deepStrictEqual(JSON.parse(runs.at(-1).input).paths, ["src/a.c"]);
  await commands.get("agentbox.reviewOpen")({ path: "src/b.c" });

  // a failed mark shows agentbox's reason
  failMark = true;
  await assert.rejects(commands.get("agentbox.reviewReject")({ item: {}, path: "src/b.c" }), /could not save marks: denied/);
  failMark = false;

  checkboxHandler({ items: [[top[3], 1]] });
  await commands.get("agentbox.reviewNext")();
  assert.strictEqual(diffs().at(-1)[2].path, "/s/1.wav");
  assert.ok(diffs().at(-1)[3].includes("(3/4)"));
  await commands.get("agentbox.reviewReject")(top[3]);
  assert.deepStrictEqual(JSON.parse(runs.at(-1).input), { mark: "reject", paths: ["s/1.wav", "s/2.wav"] });
  assert.strictEqual(M.markCounts(files).reject, 2);
  await commands.get("agentbox.reviewPrev")();
  assert.strictEqual(diffs().at(-1)[2].path, "/src/b.c");

  // blob contents: text, binary as a size, other workspaces and bad ids refused, no blob is empty
  [left, right] = diffs().at(-1).slice(1, 3);
  assert.strictEqual(await contentProvider.provideTextDocumentContent(right), "int main;\n");
  const wav = diffs().find(d => d[2].path === "/s/1.wav")[2];
  assert.ok((await contentProvider.provideTextDocumentContent(wav)).startsWith("(binary file, 2K,"));
  const other = Uri.from({ scheme: "agentbox-git", path: "/x", query: new URLSearchParams({ ws: "/etc", blob: C }).toString() });
  assert.ok((await contentProvider.provideTextDocumentContent(other)).includes("not a workspace"));
  const bad = Uri.from({ scheme: "agentbox-git", path: "/x", query: new URLSearchParams({ ws: "/ws", blob: "HEAD" }).toString() });
  assert.ok((await contentProvider.provideTextDocumentContent(bad)).includes("bad blob"));
  const none = Uri.from({ scheme: "agentbox-git", path: "/x", query: new URLSearchParams({ ws: "/ws", blob: "" }).toString() });
  assert.strictEqual(await contentProvider.provideTextDocumentContent(none), "");
  for (const a of gitCalls) assert.deepStrictEqual(a.slice(0, 4), ["--no-pager", "-C", "/ws", "cat-file"]);

  // merge: asks first (and says what is unreviewed), runs only on "Merge", with the reviewed tip
  answer = undefined;
  await commands.get("agentbox.reviewMerge")();
  assert.ok(!runs.some(r => r.args.includes("--merge")));     // cancelled
  assert.ok(warnings.at(-1)[1].detail.includes("not reviewed"), warnings.at(-1)[1].detail);
  answer = "Merge";
  await commands.get("agentbox.reviewMerge")();
  assert.deepStrictEqual(runs.at(-2).args, ["review", "amp", "--merge", "ff", "--tip", A]);
  assert.ok(infos.at(-1).startsWith("agentbox: merged review/amp-x into main"));
  assert.ok(executed.some(e => e[0] === "agentbox.refresh"));
  assert.ok(tree.getChildren()[1].item.label.startsWith("Merged · delete review/amp-x"));
  assert.strictEqual(tree.getChildren()[1].item.command.command, "agentbox.reviewDelete");
  // a merge commit needs "merge" typed
  merge = { ok: true, reason: "", ff: false, count: 3 };
  const before = runs.length;
  typed = "nope";
  await commands.get("agentbox.reviewMerge")();
  assert.ok(!runs.slice(before).some(r => r.args.includes("--merge")));
  typed = "merge";
  await commands.get("agentbox.reviewMerge")();
  assert.deepStrictEqual(runs.at(-2).args, ["review", "amp", "--merge", "commit", "--tip", A]);

  // delete: only once merged, asks first
  merged = false;
  answer = "Delete";
  await commands.get("agentbox.reviewDelete")();
  assert.ok(!runs.some(r => r.args.includes("--delete")));      // not merged: refused before asking
  merged = true;
  answer = undefined;
  await commands.get("agentbox.reviewDelete")();
  assert.ok(!runs.some(r => r.args.includes("--delete")));      // cancelled
  answer = "Delete";
  await commands.get("agentbox.reviewDelete")();
  assert.deepStrictEqual(runs.at(-1).args, ["review", "amp", "--delete", "--tip", A]);
  assert.strictEqual(contexts["agentbox.reviewing"], false);    // the review is over

  await commands.get("agentbox.reviewFiles")("amp");
  await commands.get("agentbox.reviewClose")();
  assert.strictEqual(contexts["agentbox.reviewing"], false);
  console.log("ok");
})().catch(e => { console.error(e); process.exit(1); });
