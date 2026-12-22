// KAI-338: tests for chat file-link parsing, ChatView rendering, and QChat link rendering.
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseChatFileLink, splitChatLinks } from "../dist/renderer/chat/file-links.js";
import { ReplyBody } from "../dist/renderer/chat/ChatView.js";
import { markdownElements } from "../dist/renderer/viewers/MarkdownView.js";

test("parseChatFileLink: accepts file:// URIs, absolute, ~/, and relative paths with locations", () => {
  assert.deepEqual(parseChatFileLink("file:///Users/hira/App.tsx#L12-L20"), {
    path: "/Users/hira/App.tsx",
    raw: "file:///Users/hira/App.tsx#L12-L20",
    line: 12,
    endLine: 20,
    column: null,
  });
  assert.deepEqual(parseChatFileLink("file://localhost/tmp/notes%201.md#L5"), {
    path: "/tmp/notes 1.md",
    raw: "file://localhost/tmp/notes%201.md#L5",
    line: 5,
    endLine: null,
    column: null,
  });
  assert.deepEqual(parseChatFileLink("apps/desktop/src/renderer/App.tsx:42:7"), {
    path: "apps/desktop/src/renderer/App.tsx",
    raw: "apps/desktop/src/renderer/App.tsx:42:7",
    line: 42,
    endLine: null,
    column: 7,
  });
  assert.deepEqual(parseChatFileLink("./plan.md"), {
    path: "./plan.md",
    raw: "./plan.md",
    line: null,
    endLine: null,
    column: null,
  });
  assert.deepEqual(parseChatFileLink("~/docs/spec.md"), {
    path: "~/docs/spec.md",
    raw: "~/docs/spec.md",
    line: null,
    endLine: null,
    column: null,
  });
});

test("parseChatFileLink: rejects non-file schemes, remote file:// hosts, version numbers, and anchors", () => {
  for (const rejected of [
    "",
    "#heading",
    "https://example.com/file.ts",
    "http://example.com/a/b.md",
    "mailto:test@example.com",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "file://evil.example/etc/passwd",
    "//cdn.example.com/app.js",
    "v1.2",
    "2.0",
    "/",
    "/2026/12",
  ]) {
    assert.equal(parseChatFileLink(rejected), null, `expected null for ${rejected}`);
  }
});

test("splitChatLinks: parses markdown links, bare paths, inline punctuation, and ignores http URLs", () => {
  const md = splitChatLinks("See [the plan](file:///Users/hira/plan.md#L3) for details.");
  assert.equal(md.filter((s) => s.kind === "link").length, 1);
  const link = md.find((s) => s.kind === "link");
  assert.equal(link.label, "the plan");
  assert.equal(link.link.path, "/Users/hira/plan.md");
  assert.equal(link.link.line, 3);

  const bare = splitChatLinks("Updated apps/desktop/src/renderer/App.tsx:10, and README.md.");
  const links = bare.filter((s) => s.kind === "link");
  assert.deepEqual(links.map((l) => l.link.path), ["apps/desktop/src/renderer/App.tsx", "README.md"]);
  assert.equal(links[0].link.line, 10);
  assert.equal(bare[bare.length - 1].text, ".");

  const web = splitChatLinks("Visit https://example.com/docs/index.html for more.");
  assert.equal(web.filter((s) => s.kind === "link").length, 0);
});

test("ReplyBody renders clickable chat-file-link buttons when onOpenFileLink is supplied", () => {
  const lines = [
    { runs: [{ text: "Edited src/app.ts:9 now.", bold: false, italic: false, code: false }], text: "Edited src/app.ts:9 now.", indent: 0, mono: false },
    { runs: [{ text: "const x = 'src/inside-pre.ts';", bold: false, italic: false, code: false }], text: "const x = 'src/inside-pre.ts';", indent: 0, mono: true },
  ];
  const html = renderToStaticMarkup(React.createElement(ReplyBody, { lines, onOpenFileLink: () => {} }));
  assert.match(html, /<button[^>]*class="chat-file-link"[^>]*>src\/app\.ts:9<\/button>/);
  assert.doesNotMatch(html, /inside-pre\.ts<\/button>/);
  assert.doesNotMatch(html, /href=/);
});

test("MarkdownView keeps regular document policy strict unless fileLinks options are passed", () => {
  const strict = renderToStaticMarkup(React.createElement("div", null, ...markdownElements("[spec](file:///Users/hira/spec.md)", "plan.md")));
  assert.doesNotMatch(strict, /<button/);

  const chat = renderToStaticMarkup(React.createElement("div", null, ...markdownElements("[spec](file:///Users/hira/spec.md)", "", undefined, {
    parseFileLink: (href) => parseChatFileLink(href, { explicit: true }) !== null,
    onOpenFileLink: () => {},
  })));
  assert.match(chat, /<button[^>]*class="viewer-md-link chat-file-link"[^>]*>spec<\/button>/);
  assert.doesNotMatch(chat, /href=/);
});
