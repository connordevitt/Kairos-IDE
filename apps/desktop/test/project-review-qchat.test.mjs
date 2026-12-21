// KAI-298: choosing Project Review (Review showing a project, no task or agent) opens QChat's App
// Assistant / Orchestrator pane on the right-hand side: entering it opens QChat in the right side
// panel even when the user docks QChat on the left, keeping the left edge for the project's tabs,
// and selects App Assistant once per entry. Closing or dragging it holds while Project Review lasts;
// leaving restores the side and open state QChat had before entry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { QChatSidePanel, preferredQChatTab } from "../dist/renderer/qchat/QChatPanel.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import {
  PROJECT_REVIEW_CHAT_IDLE, inProjectReview, projectReviewChatClosed, projectReviewChatStep, qchatShownSide, railForMode, railInMode, railOpened,
} from "../dist/renderer/shell/rail-visibility.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

/**
 * App.tsx's render-time logic over the workbench snapshot, step by step: the rail state (it follows
 * the mode), QChat's open flag, and the Project Review chat state.
 */
class Shell {
  constructor(preference = "left") {
    this.preference = preference;
    this.rail = railForMode("supervise");
    this.chatOpen = false;
    this.chat = PROJECT_REVIEW_CHAT_IDLE;
    this.seenSide = preference;
  }
  /** One render with the controller's snapshot. */
  render(snapshot) {
    this.rail = railInMode(this.rail, snapshot.mode);
    const step = projectReviewChatStep(this.chat, inProjectReview(snapshot.mode, snapshot.shownProjectId), this.chatOpen);
    this.chat = step.state;
    if (step.openRail) this.rail = railOpened(this.rail, snapshot.mode);
    if (step.chatOpen !== null) this.chatOpen = step.chatOpen;
    const nextSide = this.side;
    if (this.seenSide !== nextSide) {
      this.seenSide = nextSide;
      if (this.chatOpen && nextSide === "left") this.rail = railOpened(this.rail, snapshot.mode);
    }
    return this;
  }
  get side() { return qchatShownSide(this.preference, this.chat); }
  /** The chat shows in the left rail (QueueRail's chatLeft while the rail is visible). */
  get leftChat() { return this.chatOpen && this.side === "left" && this.rail.visible; }
  get rightChat() { return this.chatOpen && this.side === "right"; }
  close() { this.chatOpen = false; this.chat = projectReviewChatClosed(this.chat); }
  dock(side, mode) { this.preference = side; this.chat = projectReviewChatClosed(this.chat); this.chatOpen = true; if (side === "left") this.rail = railOpened(this.rail, mode); }
}

function controllerSetup() {
  const controller = new WorkbenchController({
    windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), initialAgentId: null,
    taskForAgent: (id) => ({ a1: "t1" })[id] ?? null, currentProject: () => "p1",
  });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  return { controller, surface };
}

test("only Review showing a project is Project Review", () => {
  assert.equal(inProjectReview("review", "p1"), true);
  assert.equal(inProjectReview("review", null), false, "a task's or agent's Review");
  assert.equal(inProjectReview("supervise", "p1"), false);
  assert.equal(inProjectReview("prototype", "p1"), false);
});

test("entering Project Review opens QChat on the right, keeps the left rail closed, and asks for the App Assistant once", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  assert.equal(shell.rail.visible, true, "Supervise shows the queue");
  assert.equal(shell.rightChat, false);
  controller.setMode("review");
  await settle();
  assert.equal(controller.current.shownProjectId, "p1");
  shell.render(controller.current);
  assert.equal(shell.rail.visible, false, "Review keeps the left rail closed so project tabs own the left edge");
  assert.equal(shell.rightChat, true);
  assert.equal(shell.leftChat, false);
  assert.equal(shell.chat.assistantSeq, 1);
  // Later renders in the same Project Review change nothing.
  shell.render(controller.current).render(controller.current);
  assert.equal(shell.chat.assistantSeq, 1);
});

test("the right override holds even when QChat docks on the left; leaving restores the left dock and closed chat", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.side, "right");
  assert.equal(shell.rightChat, true);
  assert.equal(shell.leftChat, false);
  controller.setMode("supervise");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.side, "left", "the preference applies again");
  assert.equal(shell.chatOpen, false, "the chat the entry opened closes with it");
  assert.equal(shell.chat.rightChat, false);
});

test("a chat already open on the left before entry moves right during Project Review and restores left after leaving", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  shell.chatOpen = true; // Docked on the left in Supervise.
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.rightChat, true);
  assert.equal(shell.leftChat, false);
  controller.openAgent("a1"); // An agent pick leaves Project Review for the task's Review.
  await settle();
  assert.equal(controller.current.shownProjectId, null);
  shell.render(controller.current);
  assert.equal(shell.leftChat, true, "back on the left, still open");
});

test("closing or dragging the right pane holds while Project Review lasts; the next entry opens it on the right again", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("left").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  shell.close();
  shell.render(controller.current).render(controller.current);
  assert.equal(shell.chatOpen, false, "Close holds");
  assert.equal(shell.side, "left", "and the user's dock applies again");
  shell.dock("left", "review");
  shell.render(controller.current);
  assert.equal(shell.leftChat, true, "dragging left holds");
  controller.setMode("supervise");
  await settle();
  shell.render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  assert.equal(shell.rightChat, true);
  assert.equal(shell.chat.assistantSeq, 2, "a new entry asks for the App Assistant again");
});

test("picking a task in Project Review leaves it and ends the override", async () => {
  const { controller } = controllerSetup();
  const shell = new Shell("right").render(controller.current);
  controller.setMode("review");
  await settle();
  shell.render(controller.current);
  controller.selectTask("t9", null);
  await settle();
  assert.equal(controller.current.shownTaskId, "t9");
  shell.render(controller.current);
  assert.equal(shell.chat.inReview, false);
  assert.equal(shell.chat.rightChat, false);
  assert.equal(shell.chatOpen, false);
});

test("the App Assistant pick: the last assistant tab shown, else the first, else a new one; nothing when it already shows", () => {
  const tabs = [{ tab_id: "orchestrator", mode: "orchestrator" }, { tab_id: "a", mode: "assistant" }, { tab_id: "b", mode: "assistant" }];
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", "b"), "b");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", "gone"), "a");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs }, "assistant", null), "a");
  assert.equal(preferredQChatTab({ mode: "orchestrator", tabs: [tabs[0]] }, "assistant", null), "create");
  assert.equal(preferredQChatTab({ mode: "assistant", tabs }, "assistant", null), null);
  assert.equal(preferredQChatTab(null, "assistant", null), null, "not loaded yet");
  assert.equal(preferredQChatTab({ mode: "assistant", tabs }, "orchestrator", null), "orchestrator");
});

test("docking QChat right via override keeps the task queue in the left rail and renders QChatSidePanel with preferMode", async (t) => {
  viewPrefs.update({ qchatSide: "left" });
  t.after(() => viewPrefs.update({ qchatSide: "left" }));
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  const rail = (extra) => renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} }, selectedAgentId: null, qchatOpen: true, onQChatOpen() {}, ...extra }));
  assert.match(rail({}), /Back to the task queue/, "docked left without override, the rail shows the chat");
  assert.doesNotMatch(rail({ qchatSide: "right" }), /Back to the task queue/, "with right override, the rail keeps the queue");
  const side = renderToStaticMarkup(createElement(QChatSidePanel, { bridge, projectId: "p1", projectName: "Kairos", onClose() {}, preferMode: "assistant", preferSeq: 1 }));
  assert.match(side, /Queue chat/);
  assert.match(side, /Loading QChat…/);
});
