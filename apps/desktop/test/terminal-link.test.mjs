// A clicked terminal link: which addresses open, what the prompt shows, and what a failure says.
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openWebAddress, TerminalLinkPrompt, webAddress } from "../dist/renderer/terminal-link.js";

test("webAddress: http and https only, in the form the browser loads", () => {
  assert.equal(webAddress("https://github.com/a/b/pull/7?x=1&y=2#top"), "https://github.com/a/b/pull/7?x=1&y=2#top");
  assert.equal(webAddress("http://localhost:5173/"), "http://localhost:5173/");
  assert.equal(webAddress("https://\u0430pple.com/"), "https://xn--pple-43d.com/", "a look-alike host shows as what it is");
  for (const refused of ["", "github.com", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:display", "vnc://127.0.0.1:5901",
    "https://github.com@evil.example/", "https://user:secret@evil.example/"]) assert.equal(webAddress(refused), null, refused);
});

test("the prompt shows the address and offers Open only for one that may open", () => {
  const html = (text) => renderToStaticMarkup(React.createElement(TerminalLinkPrompt, { text, shell: undefined, onClose: () => {} }));
  assert.match(html("https://\u0430pple.com/"), /https:\/\/xn--pple-43d\.com\/.*>Open</);
  assert.match(html("https://github.com@evil.example/"), /does not open.*github\.com@evil\.example/);
  assert.doesNotMatch(html("https://github.com@evil.example/"), />Open</);
});

test("openWebAddress hands the address to the shell, and a failure becomes a sentence", async () => {
  const opened = [];
  assert.equal(await openWebAddress({ openExternal: async (url) => { opened.push(url); } }, "https://ok.example/"), null);
  assert.deepEqual(opened, ["https://ok.example/"]);
  assert.match(await openWebAddress({ openExternal: async () => { throw new Error("no browser"); } }, "https://ok.example/"), /did not open: no browser/);
});
