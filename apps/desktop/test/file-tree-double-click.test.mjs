// KAI-338: static render checks for FileTreePanel double-click native open tooltip & inline prompt.
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileTreeView } from "../dist/renderer/files/FileTreePanel.js";

const fileRow = {
  type: "entry",
  entry: { name: "notes.md", path: "docs/notes.md", kind: "file", size: 42, mtime_ms: 0 },
  depth: 0,
  expanded: false,
  loading: false,
};

const dirRow = {
  type: "entry",
  entry: { name: "src", path: "src", kind: "dir", size: null, mtime_ms: 0 },
  depth: 0,
  expanded: false,
  loading: false,
};

test("FileTreeView advertises double-click native open on files when enabled", () => {
  const html = renderToStaticMarkup(React.createElement(FileTreeView, {
    title: "Worktree",
    rows: [dirRow, fileRow],
    selected: null,
    filter: "",
    canOpenNative: true,
    onFilter: () => {},
    onRefresh: () => {},
    onRowClick: () => {},
    onRowDoubleClick: () => {},
    onKeyDown: () => {},
  }));
  assert.match(html, /Double-click to open in default app/);
  assert.match(html, /title="src"/);
});

test("FileTreeView renders inline Reveal in Finder prompt for non-openable files", () => {
  const html = renderToStaticMarkup(React.createElement(FileTreeView, {
    title: "Worktree",
    rows: [fileRow],
    selected: "docs/notes.md",
    filter: "",
    canOpenNative: true,
    nativePrompt: {
      path: "run.command",
      name: "run.command",
      message: "run.command is not auto-opened because it may be runnable or unrecognized.",
      busy: false,
      error: null,
    },
    onRevealPrompt: () => {},
    onDismissPrompt: () => {},
    onFilter: () => {},
    onRefresh: () => {},
    onRowClick: () => {},
    onKeyDown: () => {},
  }));
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /run\.command is not auto-opened/);
  assert.match(html, />Reveal in Finder</);
  assert.match(html, />Cancel</);
});
