// KAI-327: New Task's and New Agent's Own worktree toggle (M16 section 5). It starts on exactly when the
// project has a Git repository, and a launch sends only what differs from that rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NO_EDIT, WorkspaceField, folderChoices, placesOf, wantsWorktree, workspaceNote, workspaceOptions } from "../dist/renderer/queue/workspace-choice.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";

const FOLDER = "/Users/me/Kairos/projects/p1/workspace";
const none = { repositories: [], folder: FOLDER };
const one = { repositories: ["/code/app"], folder: FOLDER };
const two = { repositories: ["/code/app", "/code/site"], folder: FOLDER };
const edit = (e) => ({ ...NO_EDIT, ...e });

test("the toggle starts off without a repository and on with one, and the default sends nothing", () => {
  assert.equal(wantsWorktree(none, NO_EDIT), false);
  assert.equal(wantsWorktree(one, NO_EDIT), true);
  for (const places of [none, one, two, null]) assert.deepEqual(workspaceOptions(places, NO_EDIT, false), {});
});

test("a changed toggle or folder is sent, and nothing when it is put back", () => {
  assert.deepEqual(workspaceOptions(none, edit({ worktree: true }), false), { worktree: true });
  assert.deepEqual(workspaceOptions(none, edit({ worktree: false }), false), {});
  assert.deepEqual(workspaceOptions(none, edit({ worktree: false, folder: "/notes" }), false), { folder: "/notes" });
  assert.deepEqual(workspaceOptions(none, edit({ worktree: true, folder: "/notes" }), false), { worktree: true }, "a folder picked before turning it on is not sent");
  assert.deepEqual(workspaceOptions(one, edit({ worktree: false }), false), { worktree: false });
  assert.deepEqual(workspaceOptions(one, edit({ worktree: false, folder: "/code/app" }), false), { worktree: false });
  assert.deepEqual(workspaceOptions(two, edit({ worktree: false }), false), { folder: "/code/app" }, "with several checkouts the shown one is named");
});

test("another Mac gets only a toggle the user moved, never a folder of this one", () => {
  assert.deepEqual(workspaceOptions(none, edit({ worktree: true }), true), { worktree: true });
  assert.deepEqual(workspaceOptions(none, edit({ worktree: false, folder: "/notes" }), true), { worktree: false });
});

test("the folders offered are the checkouts, or the project's folder, plus the one picked", () => {
  assert.deepEqual(folderChoices(none, NO_EDIT), [FOLDER]);
  assert.deepEqual(folderChoices(two, edit({ folder: "/notes" })), ["/code/app", "/code/site", "/notes"]);
});

test("an answer that is not a project.repositories one hides the field", () => {
  assert.deepEqual(placesOf({ project_id: "p1", repositories: [{ repository_id: "r", path: "/code/app" }], folder: FOLDER }), one);
  for (const bad of [null, {}, { repositories: [] }, { folder: FOLDER }]) assert.equal(placesOf(bad), null);
  assert.equal(workspaceNote(null, NO_EDIT), null);
});

test("Custom and Maximal show the toggle; Minimal shows none, and the note still says there is no worktree", () => {
  const field = (places, value = NO_EDIT, extra = {}) => renderToStaticMarkup(createElement(WorkspaceField, { remote: false, ...extra, choice: { places, edit: value, setEdit() {}, pickFolder() {}, apply: (plan) => plan } }));
  try {
    for (const viewStyle of ["custom", "maximal"]) {
      viewPrefs.update({ viewStyle });
      assert.match(field(none), /<input type="checkbox"\/><span>Own worktree<\/span>/);
      assert.match(field(none), /aria-label="Works in".*Project folder.*Choose folder…/s);
      assert.match(field(one), /<input type="checkbox" checked=""\/><span>Own worktree<\/span>/);
      assert.doesNotMatch(field(one), /Works in/);
      assert.doesNotMatch(field(none, NO_EDIT, { remote: true }), /Works in/);
      assert.equal(field(null), "", "an older kairosd");
    }
    viewPrefs.update({ viewStyle: "minimal" });
    assert.equal(field(none), "");
    assert.match(workspaceNote(none, NO_EDIT), /no Git repository.*no worktree/);
    assert.equal(workspaceNote(one, NO_EDIT), "The agent gets its own worktree.");
  } finally {
    viewPrefs.update({ viewStyle: "custom" });
  }
});
