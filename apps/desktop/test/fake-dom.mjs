// The least DOM React needs to mount a page and answer a change event, for tests of what happens over
// time (effects, switching, leaving). It has no layout, styles, or selectors. Import it before react-dom/client.
import { MemoryStore } from "./workbench-fakes.mjs";

class FakeEvents {
  listeners = [];
  addEventListener(type, fn, options) { this.listeners.push({ type, fn, capture: options === true || options?.capture === true }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn); }
  fire(event, capture = false) { for (const l of [...this.listeners]) if (l.type === event.type && l.capture === capture) l.fn(event); }
}
class FakeNode extends FakeEvents {
  childNodes = []; parentNode = null;
  constructor(nodeType, nodeName, ownerDocument) { super(); Object.assign(this, { nodeType, nodeName, ownerDocument }); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { const all = this.parentNode?.childNodes ?? []; return all[all.indexOf(this) + 1] ?? null; }
  appendChild(node) { return this.insertBefore(node, null); }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before === null ? this.childNodes.length : this.childNodes.indexOf(before), 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node) { this.childNodes = this.childNodes.filter((n) => n !== node); node.parentNode = null; return node; }
  contains(node) { for (let n = node; n != null; n = n.parentNode) if (n === this) return true; return false; }
  getRootNode() { return this.ownerDocument; }
  get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(text) { this.childNodes = []; if (text !== "") this.appendChild(this.ownerDocument.createTextNode(text)); }
}
class FakeElement extends FakeNode {
  attributes = {}; namespaceURI = "http://www.w3.org/1999/xhtml";
  style = { setProperty() {}, removeProperty() {} };
  constructor(tag, doc) { super(1, tag.toUpperCase(), doc); this.tagName = this.nodeName; this.localName = tag; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return name in this.attributes; }
  removeAttribute(name) { delete this.attributes[name]; }
  #value = null;
  get value() { return this.#value ?? this.getAttribute("value") ?? ""; }
  set value(next) { this.#value = String(next); }
  get options() { return this.all((n) => n.nodeName === "OPTION"); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() {} scrollIntoView() {} scrollTo() {}
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  /** Every element below this one that `match` accepts. */
  all(match) { return this.childNodes.flatMap((n) => (n.nodeType === 1 ? [...(match(n) ? [n] : []), ...n.all(match)] : [])); }
  labelled(label) { return this.all((n) => n.getAttribute("aria-label") === label)[0] ?? null; }
}
class FakeDocument extends FakeNode {
  visibilityState = "visible"; activeElement = null; hasFocus() { return true; }
  constructor() { super(9, "#document", null); this.documentElement = new FakeElement("html", this); this.body = new FakeElement("body", this); this.appendChild(this.documentElement).appendChild(this.body); }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(namespaceURI, tag) { return Object.assign(new FakeElement(tag, this), { namespaceURI }); }
  createTextNode(text) { return Object.assign(new FakeNode(3, "#text", this), { nodeValue: String(text) }); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

/** Puts a window and document on globalThis; returns the document. */
export function installFakeDom() {
  const document = new FakeDocument();
  const window = Object.assign(new FakeEvents(), {
    document, navigator: globalThis.navigator, HTMLIFrameElement: class {},
    matchMedia: () => Object.assign(new FakeEvents(), { matches: false }),
    getSelection: () => null, getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: (id) => clearTimeout(id),
  });
  document.defaultView = window;
  for (const [key, value] of Object.entries({ window, document, localStorage: new MemoryStore(), requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame, HTMLElement: FakeElement, Node: FakeNode })) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return document;
}

/** The user picks `value` in `select`: React hears it at its root container, as in a browser. */
export function choose(container, select, value) {
  for (const option of select.options) option.selected = option.value === value;
  select.value = value;
  const event = { type: "change", target: select, srcElement: select, timeStamp: Date.now(), bubbles: true, cancelable: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {} };
  container.fire(event, true);
  container.fire(event, false);
}

/** The user clicks `target` (or right-clicks it, with type "contextmenu"). */
export function click(container, target, type = "click") {
  const event = { type, target, srcElement: target, button: type === "click" ? 0 : 2, timeStamp: Date.now(), bubbles: true, cancelable: true, defaultPrevented: false, preventDefault() {}, stopPropagation() {} };
  container.fire(event, true);
  container.fire(event, false);
}
