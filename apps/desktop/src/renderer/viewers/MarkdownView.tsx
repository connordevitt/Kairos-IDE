// M18 Markdown rendering (KAI-091 Lane 4): the parsed AST becomes React
// elements only. Document text reaches the DOM as text nodes (React escapes
// it), so HTML in a document renders literally. No element gets an href,
// src, style, or event attribute from document content: internal links are
// buttons that call onOpenDocument, and every other link is inert text with
// its URL shown beside it.
import { Fragment, useMemo, type ReactNode } from "react";
import { classifyLink } from "./links.js";
import { parseMarkdown, plainText, type Block, type Inline } from "./md-parser.js";

export type MarkdownLinkOptions = {
  /** KAI-338: optional chat file-link hook. When provided, links that match `parseFileLink` become clickable buttons without changing viewers/links.ts for regular documents. */
  parseFileLink?: (href: string) => boolean;
  onOpenFileLink?: (href: string) => void;
  linkifyText?: (text: string, keyPrefix: string) => ReactNode[];
};

export type MarkdownViewProps = {
  source: string;
  /** The document's root-relative path; relative links resolve against it. */
  documentPath: string;
  onOpenDocument?: (path: string) => void;
  fileLinks?: MarkdownLinkOptions | undefined;
};

type Ctx = { documentPath: string; open: (path: string) => void; fileLinks?: MarkdownLinkOptions | undefined };

/** Scrolls the document containing `from` to the heading with this slug. */
function scrollToAnchor(from: HTMLElement, slug: string): void {
  const body = from.closest(".viewer-md-body");
  if (body === null) return;
  for (const el of Array.from(body.querySelectorAll<HTMLElement>("[data-anchor]"))) {
    if (el.dataset["anchor"] === slug) { el.scrollIntoView({ block: "start" }); return; }
  }
}

function inlines(nodes: Inline[], ctx: Ctx, keyPrefix = ""): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}${index}`;
    switch (node.t) {
      case "text": return ctx.fileLinks?.linkifyText !== undefined ? <Fragment key={key}>{ctx.fileLinks.linkifyText(node.v, `${key}.`)}</Fragment> : <Fragment key={key}>{node.v}</Fragment>;
      case "code": return <code key={key} className="viewer-md-code">{ctx.fileLinks?.linkifyText !== undefined ? ctx.fileLinks.linkifyText(node.v, `${key}.`) : node.v}</code>;
      case "em": return <em key={key}>{inlines(node.c, ctx, `${key}.`)}</em>;
      case "strong": return <strong key={key}>{inlines(node.c, ctx, `${key}.`)}</strong>;
      case "del": return <del key={key}>{inlines(node.c, ctx, `${key}.`)}</del>;
      case "br": return <br key={key} />;
      case "image":
        // Images never load: a document cannot make the webview fetch a URL.
        return <span key={key} className="viewer-md-inert viewer-md-image" title={node.src}>[image: {node.alt === "" ? "untitled" : node.alt}] <span className="viewer-md-url">{node.src}</span></span>;
      case "link": {
        const target = classifyLink(node.href, ctx.documentPath);
        const label = inlines(node.c, ctx, `${key}.`);
        if (target.kind === "document") {
          return <button key={key} type="button" className="viewer-md-link" title={target.path} onClick={() => ctx.open(target.path)}>{label}</button>;
        }
        if (target.kind === "anchor") {
          return <button key={key} type="button" className="viewer-md-link" title={`#${target.slug}`} onClick={(event) => scrollToAnchor(event.currentTarget, target.slug)}>{label}</button>;
        }
        if (ctx.fileLinks?.onOpenFileLink !== undefined && ctx.fileLinks.parseFileLink?.(node.href) === true) {
          return <button key={key} type="button" className="viewer-md-link chat-file-link" title={`Open in Review: ${node.href}`} onClick={() => ctx.fileLinks!.onOpenFileLink!(node.href)}>{label}</button>;
        }
        const text = plainText(node.c);
        return (
          <span key={key} className="viewer-md-inert" title={target.url}>
            {label}
            {text === target.url || target.url === "" ? null : <> <span className="viewer-md-url">({target.url})</span></>}
          </span>
        );
      }
    }
  });
}

function blocks(nodes: Block[], ctx: Ctx, tight = false, keyPrefix = ""): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}${index}`;
    switch (node.t) {
      case "heading": {
        const H = `h${node.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return <H key={key} data-anchor={node.slug}>{inlines(node.c, ctx)}</H>;
      }
      case "paragraph":
        return tight ? <Fragment key={key}>{inlines(node.c, ctx)}</Fragment> : <p key={key}>{inlines(node.c, ctx)}</p>;
      case "code":
        return <pre key={key} className="viewer-md-pre" data-lang={node.lang === "" ? undefined : node.lang}><code>{node.v}</code></pre>;
      case "blockquote":
        return <blockquote key={key}>{blocks(node.c, ctx, false, `${key}.`)}</blockquote>;
      case "hr":
        return <hr key={key} />;
      case "list": {
        const items = node.items.map((item, i) => (
          <li key={i} className={item.task === null ? undefined : "viewer-md-task"}>
            {item.task === null ? null : <input type="checkbox" checked={item.task} disabled readOnly aria-label={item.task ? "done" : "not done"} />}
            {blocks(item.c, ctx, node.tight, `${key}.${i}.`)}
          </li>
        ));
        return node.ordered
          ? <ol key={key} start={node.start === 1 ? undefined : node.start}>{items}</ol>
          : <ul key={key}>{items}</ul>;
      }
      case "table":
        return (
          <div key={key} className="viewer-md-table-wrap">
            <table className="viewer-md-table">
              <thead>
                <tr>{node.head.map((cell, c) => <th key={c} className={node.align[c] ? `viewer-md-align-${node.align[c]}` : undefined}>{inlines(cell, ctx)}</th>)}</tr>
              </thead>
              <tbody>
                {node.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} className={node.align[c] ? `viewer-md-align-${node.align[c]}` : undefined}>{inlines(cell, ctx)}</td>)}</tr>)}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/** The rendered element tree for a document; pure, so tests can walk it and click links. */
export function markdownElements(source: string, documentPath: string, onOpenDocument?: (path: string) => void, fileLinks?: MarkdownLinkOptions): ReactNode[] {
  return blocks(parseMarkdown(source), { documentPath, open: (path) => onOpenDocument?.(path), fileLinks });
}

export function MarkdownView(props: MarkdownViewProps) {
  const { source, documentPath, onOpenDocument, fileLinks } = props;
  const rendered = useMemo(() => markdownElements(source, documentPath, onOpenDocument, fileLinks), [source, documentPath, onOpenDocument, fileLinks]);
  return <div className="viewer-md-body">{rendered}</div>;
}
