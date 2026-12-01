// Copyright (c) 2026 SEDAudio Ltd.
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-SEDAudio-Commercial
// See LICENSING.md.
//
// Per-file review of a clone-mode review branch in VS Code: a Review view with the branch's files (binary files
// and lockfiles collapsed into groups), checkboxes choosing which files to step through, and VS Code's own
// diff editor with previous / next / accept / reject buttons in its title bar. Marks are notes kept by agentbox
// (`review --mark`); they never merge, reset or change a branch.
//
// What runs: `agentbox review <profile> --json`, `agentbox review <profile> --files --json [--tip <hex>]` and
// `agentbox review <profile> --mark --tip <hex>` (paths on stdin, as JSON), and on the host
// `git -C <workspace> cat-file blob|-s <hex>`. No file path or branch name is ever on a command line, and
// nothing runs through a shell except agentbox.cmd on Windows (with fixed words, a profile name, hex).
"use strict";

const vscode = require("vscode");
const cp = require("child_process");
const M = require("./model");

const SCHEME = "agentbox-git";
const BLOB_MAX = 64 << 20;

/** git on the host, no shell, hex arguments only. Resolves to a Buffer. */
function git(ws, args) {
  if (!args.every(a => /^(?:cat-file|blob|-s|[0-9a-f]{40}|[0-9a-f]{64})$/.test(a))) return Promise.reject(new Error("bad git arguments"));
  return new Promise((resolve, reject) => {
    cp.execFile("git", ["--no-pager", "-C", ws, ...args], { encoding: "buffer", maxBuffer: BLOB_MAX, timeout: 60000,
      windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
    (err, stdout, stderr) => err ? reject(new Error(String(stderr || err.message).trim())) : resolve(stdout));
  });
}

// ------------------------------------------------------------- the session
/** One branch under review: its files document, which files are selected, where the cursor is. */
class Session {
  constructor(doc, checked) {
    this.doc = doc;
    this.checked = checked || M.defaultChecked(doc.files);
    this.current = null;            // the path on show in the diff editor
  }
  get name() { return this.doc.profile; }
  queue() { return M.queue(this.doc.files, this.checked); }
  file(path) { return this.doc.files.find(f => f.path === path) || null; }
  /** New data for the same branch: keep the selection (new files are selected unless grouped). */
  update(doc) {
    const known = new Set(this.doc.files.map(f => f.path));
    const checked = new Set([...this.checked].filter(p => doc.files.some(f => f.path === p)));
    for (const f of doc.files) if (!known.has(f.path) && !f.group) checked.add(f.path);
    this.doc = doc;
    this.checked = checked;
  }
}

// --------------------------------------------------------------- the tree
class ReviewTree {
  constructor() {
    this.session = null;
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
  }

  refresh() { this.emitter.fire(); }

  getTreeItem(el) { return el.item; }

  getChildren(el) {
    const s = this.session;
    if (!s) return [];
    if (el) return el.children || [];
    const { loose, groups } = M.layout(s.doc.files);
    const c = M.markCounts(s.doc.files);
    const head = new vscode.TreeItem(`${s.name}: ${M.clean(s.doc.branch, 120)}`);
    head.description = `${c.accept} accepted · ${c.reject} rejected · ${c.unreviewed} unreviewed of ${c.files}`;
    head.tooltip = `tip ${s.doc.tip.slice(0, 12)} against ${s.doc.base.slice(0, 12)}. Marks are your notes: merging (agentbox review) still takes the whole branch.`;
    head.iconPath = new vscode.ThemeIcon("git-pull-request");
    head.contextValue = "review-head";
    const m = s.doc.merge;
    const mg = new vscode.TreeItem(m.ok ? `Merge into ${s.doc.target || "the checked-out branch"}…` : `Can't merge: ${s.doc.status}`);
    mg.description = m.ok ? `${m.ff ? "fast-forward" : "merge commit"} · ${m.count} commit${m.count === 1 ? "" : "s"}` : m.reason;
    mg.tooltip = m.ok ? "Asks first. Marks are not needed to merge; rejected or unreviewed files are pointed out before it runs." : m.reason;
    mg.iconPath = new vscode.ThemeIcon(m.ok ? "git-merge" : "circle-slash");
    mg.contextValue = "review-merge";
    if (m.ok) mg.command = { command: "agentbox.reviewMerge", title: "Merge" };
    if (s.doc.status === "merged") {
      mg.label = `Merged · delete ${M.clean(s.doc.branch, 120)}…`;
      mg.description = "git branch -d";
      mg.tooltip = "The branch is in the checked-out branch already. Deleting it asks first; git refuses an unmerged branch.";
      mg.iconPath = new vscode.ThemeIcon("trash");
      mg.command = { command: "agentbox.reviewDelete", title: "Delete" };
    }
    return [{ item: head }, { item: mg }, ...loose.map(f => this.fileNode(f)), ...groups.map(g => this.groupNode(g))];
  }

  fileNode(f) {
    const s = this.session;
    const { name, description } = M.fileLabel(f);
    const it = new vscode.TreeItem(`${M.markGlyph(f.mark)} ${name}`);
    it.id = `file:${s.doc.tip}:${f.path}`;
    it.description = description;
    it.tooltip = `${M.clean(f.path, 500)}${f.mark ? ` (${f.mark}ed)` : ""}`;
    it.checkboxState = s.checked.has(f.path) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    it.iconPath = new vscode.ThemeIcon(f.mark === "accept" ? "pass" : f.mark === "reject" ? "error" : "circle-large-outline",
      f.mark === "accept" ? new vscode.ThemeColor("charts.green") : f.mark === "reject" ? new vscode.ThemeColor("charts.red") : undefined);
    it.contextValue = "review-file";
    it.command = { command: "agentbox.reviewOpen", title: "Open Diff", arguments: [{ path: f.path }] };
    if (s.current === f.path) it.description = `◀ ${it.description}`;
    return { item: it, path: f.path };
  }

  groupNode(g) {
    const s = this.session;
    const c = M.markCounts(g.files);
    const it = new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Collapsed);
    it.id = `group:${s.doc.tip}:${g.key}`;
    it.description = `${g.files.length} files` + (c.accept ? ` · ${c.accept} accepted` : "") + (c.reject ? ` · ${c.reject} rejected` : "");
    const all = g.files.every(f => s.checked.has(f.path));
    it.checkboxState = all ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    it.tooltip = `${g.label}: ${g.files.length} files, left out of Next / Previous unless checked. Accept or reject them all from the context menu.`;
    it.iconPath = new vscode.ThemeIcon(c.reject ? "error" : c.accept === g.files.length ? "pass" : "file-binary");
    it.contextValue = "review-group";
    return { item: it, group: g.key, children: g.files.map(f => this.fileNode(f)) };
  }
}

// -------------------------------------------------------- blob contents
class BlobProvider {
  constructor(allowed) { this.allowed = allowed; }

  /** agentbox-git:/<path>?ws=<workspace>&blob=<hex or empty>&bin=1 */
  async provideTextDocumentContent(uri) {
    const q = new URLSearchParams(uri.query);
    const ws = q.get("ws") || "", blob = q.get("blob") || "";
    if (!this.allowed(ws)) return "(not a workspace under review)";
    if (!blob) return "";
    if (!M.OID_RE.test(blob)) return "(bad blob id)";
    try {
      if (q.get("bin")) {
        const n = parseInt(String(await git(ws, ["cat-file", "-s", blob])).trim(), 10);
        return `(binary file, ${M.fmtBytes(n)}, blob ${blob.slice(0, 12)})\n\nNot shown as text. Accept or reject it from the title bar or the Review view.`;
      }
      return (await git(ws, ["cat-file", "blob", blob])).toString("utf8");
    } catch (e) {
      return `(could not read blob ${blob.slice(0, 12)}: ${M.clean(e.message, 300)})`;
    }
  }
}

// --------------------------------------------------------------- register
function registerReview(ctx, { runAgentbox, checkName, nameOf, pickProfile, provider }) {
  const tree = new ReviewTree();
  const view = vscode.window.createTreeView("agentbox.reviewFiles", { treeDataProvider: tree, manageCheckboxStateManually: true });
  const status = vscode.window.createStatusBarItem("agentbox.review", vscode.StatusBarAlignment.Left, 49);
  status.name = "agentbox review";
  status.command = "agentbox.reviewFiles.focus";
  const blobs = new BlobProvider(ws => Boolean(tree.session && tree.session.doc.workspace === ws));
  ctx.subscriptions.push(view, status, tree.emitter, vscode.workspace.registerTextDocumentContentProvider(SCHEME, blobs));

  const s = () => tree.session;
  const cmd = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => {
    try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`agentbox: ${M.clean(e.message, 500)}`); }
  }));

  const show = () => {
    const ses = s();
    vscode.commands.executeCommand("setContext", "agentbox.reviewing", Boolean(ses));
    tree.refresh();
    if (!ses) { status.hide(); view.message = undefined; return; }
    const q = ses.queue();
    const i = q.findIndex(f => f.path === ses.current);
    const c = M.markCounts(ses.doc.files);
    status.text = `$(checklist) review ${i >= 0 ? `${i + 1}/${q.length}` : `${q.length} selected`} · ${c.accept}✓ ${c.reject}✗ ${c.unreviewed} left`;
    status.tooltip = `agentbox review: ${ses.name} ${M.clean(ses.doc.branch, 120)}`;
    status.show();
    view.message = c.unreviewed || !ses.doc.merge.ok ? undefined : "Every file has a mark: merge from the row below when you're happy.";
  };

  async function load(name, tip) {
    const args = ["review", checkName(name), "--files", "--json"];
    if (tip) {
      if (!M.OID_RE.test(tip)) throw new Error("not a commit id");
      args.push("--tip", tip);
    }
    let out;
    try {
      out = await runAgentbox(args, 120000);
    } catch (e) {
      throw new Error((e.stderr || "").trim() || e.message);
    }
    return M.parseFiles(out);
  }

  /** Which review branch: the only one waiting, else ask. Returns a tip or null (cancelled / none). */
  async function pickBranch(name) {
    const data = JSON.parse(await runAgentbox(["review", checkName(name), "--json"], 120000));
    const p = (data.profiles || []).find(x => x.name === name) || {};
    const items = (p.items || []).filter(i => i.kind === "branch" && M.OID_RE.test(i.tip || ""));
    const choices = items.filter(i => i.status === "ready" || i.status === "diverged");
    if (!choices.length) {
      const merged = items.filter(i => i.status === "merged").length;
      vscode.window.showInformationMessage(`agentbox: nothing in ${name} is waiting for review` +
        (merged ? ` (${merged} review branch${merged === 1 ? " is" : "es are"} merged already)` : " (Fetch for Review first)"));
      return null;
    }
    if (choices.length === 1) return choices[0].tip;
    const pick = await vscode.window.showQuickPick(choices.map(i => ({ label: M.clean(i.branch, 120),
      description: `${M.clean(i.status, 20)} · ${i.ahead || 0} commits`, detail: M.clean(i.title || "", 200), tip: i.tip })),
    { placeHolder: `${name}: which branch to review` });
    return pick ? pick.tip : null;
  }

  async function reload() {
    const ses = s();
    if (!ses) return;
    ses.update(await load(ses.name, ses.doc.tip));
    show();
  }

  function uris(f) {
    const d = s().doc;
    const mk = (path, blob) => vscode.Uri.from({ scheme: SCHEME, path: "/" + path,
      query: new URLSearchParams({ ws: d.workspace, blob: blob || "", ...(f.binary ? { bin: "1" } : {}) }).toString() });
    return [mk(f.old || f.path, f.old_blob), mk(f.path, f.new_blob)];
  }

  async function open(path) {
    const ses = s();
    const f = ses && ses.file(path);
    if (!f) return;
    ses.current = path;
    const q = ses.queue();
    const i = q.findIndex(x => x.path === path);
    const pos = i >= 0 ? `${i + 1}/${q.length}` : "not selected";
    const [left, right] = uris(f);
    const title = `${M.clean(f.path.split("/").pop(), 80)} ${M.markGlyph(f.mark)} (${pos}) · ${f.status === "A" ? "added" : f.status === "D" ? "deleted" : f.old ? "renamed" : "review"}`;
    await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true, preserveFocus: false });
    show();
  }

  /** The file a diff editor of ours shows (the title bar's argument, else the active editor), or null. */
  function editorPath(arg) {
    const ses = s();
    const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
    if (!ses || !uri || uri.scheme !== SCHEME) return null;
    const p = uri.path.replace(/^\//, "");
    const f = ses.doc.files.find(x => x.path === p || x.old === p);
    return f ? f.path : null;
  }

  async function step(dir, arg) {
    const ses = s();
    if (!ses) return;
    const p = editorPath(arg);
    if (p) ses.current = p;
    const q = ses.queue();
    if (!q.length) { vscode.window.showInformationMessage("agentbox: no files selected for review (check some in the Review view)"); return; }
    const i = q.findIndex(f => f.path === ses.current);
    const j = i < 0 ? (dir > 0 ? 0 : q.length - 1) : i + dir;
    if (j < 0 || j >= q.length) { vscode.window.setStatusBarMessage(`agentbox: ${dir > 0 ? "last" : "first"} selected file`, 3000); return; }
    await open(q[j].path);
  }

  /** Mark files (a tree node, else the file on show); from the editor, then on to the next unreviewed file. */
  async function mark(markValue, node) {
    const ses = s();
    if (!ses) return;
    if (!(node && node.item)) {               // the title bar passes the editor's URI, not one of our tree nodes
      const p = editorPath(node);
      if (p) ses.current = p;
      node = null;
    }
    const fromEditor = !node;
    const paths = node && node.group ? ses.doc.files.filter(f => f.group === node.group).map(f => f.path)
      : [node && node.path ? node.path : ses.current].filter(Boolean);
    if (!paths.length) return;
    let out;
    try {
      out = await runAgentbox(["review", checkName(ses.name), "--mark", "--tip", ses.doc.tip], 120000,
        JSON.stringify({ mark: markValue, paths }));
    } catch (e) {
      let why = "";
      try { why = JSON.parse(e.stdout || "").error || ""; } catch (_) { /* not JSON: use stderr */ }
      throw new Error(why || (e.stderr || "").trim() || e.message);
    }
    ses.update(M.parseFiles(out));
    if (fromEditor && markValue) {
      const q = ses.queue();
      const j = M.nextUnreviewed(q, q.findIndex(f => f.path === ses.current));
      if (j >= 0) { await open(q[j].path); return; }
      vscode.window.showInformationMessage("agentbox: every selected file has a mark");
    }
    show();
  }

  cmd("agentbox.reviewFiles", async arg => {
    const name = nameOf(arg, provider) || await pickProfile(provider, r => r.mode === "clone", "review in VS Code");
    if (!name) return;
    const tip = await pickBranch(name);
    if (!tip) return;
    const doc = await load(name, tip);
    tree.session = new Session(doc, s() && s().doc.tip === doc.tip ? s().checked : null);
    show();
    await vscode.commands.executeCommand("agentbox.reviewFiles.focus");
    const q = tree.session.queue();
    const j = M.nextUnreviewed(q, -1);
    if (j >= 0) await open(q[j].path);
  });
  cmd("agentbox.reviewOpen", arg => open(arg && arg.path));
  cmd("agentbox.reviewNext", arg => step(1, arg));
  cmd("agentbox.reviewPrev", arg => step(-1, arg));
  cmd("agentbox.reviewAccept", node => mark("accept", node));
  cmd("agentbox.reviewReject", node => mark("reject", node));
  cmd("agentbox.reviewClear", node => mark(null, node));
  /** Merge the reviewed tip into the workspace's checked-out branch, after a fresh check and the owner's yes:
   * a modal for a fast-forward, typing "merge" for a merge commit (as `agentbox review` asks). */
  async function merge() {
    const ses = s();
    if (!ses) return;
    await reload();
    const d = ses.doc, m = d.merge, c = M.markCounts(d.files);
    if (!m.ok) { vscode.window.showWarningMessage(`agentbox: can't merge ${M.clean(d.branch, 120)}: ${m.reason}`); return; }
    const into = d.target || "the checked-out branch";
    const note = c.reject || c.unreviewed
      ? `\n\nNote: ${[c.reject && `${c.reject} rejected`, c.unreviewed && `${c.unreviewed} not reviewed`].filter(Boolean).join(" and ")}` +
        ` of ${c.files} files. The merge takes them all.` : "";
    const what = `${m.count} commit${m.count === 1 ? "" : "s"} from ${M.clean(d.branch, 120)} into ${into}`;
    if (m.ff) {
      const go = await vscode.window.showWarningMessage(`Fast-forward ${into}?`, { modal: true,
        detail: `git merge --ff-only: ${what}, in ${M.clean(d.workspace, 200)}.${note}` }, "Merge");
      if (go !== "Merge") return;
    } else {
      const typed = await vscode.window.showInputBox({ title: `Merge commit on ${into}`, ignoreFocusOut: true,
        prompt: `${into} has moved on, so this makes a merge commit (git merge --no-ff) with ${what}. On a conflict ` +
          `it is aborted at once and nothing changes.${note.replace(/\n/g, " ")} Type merge to go ahead.`,
        validateInput: v => v === "merge" || v === "" ? null : "type merge exactly" });
      if (typed !== "merge") return;
    }
    let res;
    try {
      res = JSON.parse(await runAgentbox(["review", checkName(ses.name), "--merge", m.ff ? "ff" : "commit", "--tip", d.tip], 600000));
    } catch (e) {
      try { res = JSON.parse(e.stdout || ""); } catch (_) { throw new Error((e.stderr || "").trim() || e.message); }
    }
    const lines = (Array.isArray(res.lines) ? res.lines : []).map(l => M.clean(l, 300)).join("\n");
    if (res.ok) {
      vscode.window.showInformationMessage(`agentbox: merged ${M.clean(d.branch, 120)} into ${into}`, { modal: true, detail: lines });
      await reload();
      vscode.commands.executeCommand("agentbox.refresh");
    } else {
      vscode.window.showErrorMessage(`agentbox: merge not done: ${M.clean(res.msg, 300)}`, { modal: true, detail: lines });
    }
  }

  async function del() {
    const ses = s();
    if (!ses) return;
    await reload();
    const d = ses.doc;
    if (d.status !== "merged") { vscode.window.showWarningMessage(`agentbox: ${M.clean(d.branch, 120)} is not merged: only merged review branches are deleted`); return; }
    const go = await vscode.window.showWarningMessage(`Delete ${M.clean(d.branch, 120)}?`, { modal: true,
      detail: `git branch -d, in ${M.clean(d.workspace, 200)}. It is merged into ${d.target || "the checked-out branch"}; git refuses an unmerged branch.` }, "Delete");
    if (go !== "Delete") return;
    let res;
    try {
      res = JSON.parse(await runAgentbox(["review", checkName(ses.name), "--delete", "--tip", d.tip], 120000));
    } catch (e) {
      try { res = JSON.parse(e.stdout || ""); } catch (_) { throw new Error((e.stderr || "").trim() || e.message); }
    }
    if (!res.ok) { vscode.window.showErrorMessage(`agentbox: ${M.clean(res.msg, 300)}`); return; }
    vscode.window.showInformationMessage(`agentbox: ${M.clean(res.msg, 300)}`);
    tree.session = null;
    show();
    vscode.commands.executeCommand("agentbox.refresh");
  }

  cmd("agentbox.reviewRefresh", reload);
  cmd("agentbox.reviewDelete", del);
  cmd("agentbox.reviewMerge", merge);
  cmd("agentbox.reviewClose", () => { tree.session = null; show(); });

  view.onDidChangeCheckboxState(e => {
    const ses = s();
    if (!ses) return;
    for (const [node, state] of e.items) {
      const on = state === vscode.TreeItemCheckboxState.Checked;
      const paths = node.group ? ses.doc.files.filter(f => f.group === node.group).map(f => f.path) : [node.path];
      for (const p of paths) if (p) (on ? ses.checked.add(p) : ses.checked.delete(p));
    }
    show();
  }, null, ctx.subscriptions);
  show();
}

module.exports = { registerReview };
