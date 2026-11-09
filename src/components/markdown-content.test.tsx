// @vitest-environment jsdom
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ArtifactContent } from "./artifact-content.js";

const id = "00000000-0000-0000-0000-000000000001";
const otherId = "00000000-0000-0000-0000-000000000002";
function render(content: string, attachments: { id: string; title: string; mediaType: string }[] = [], format: "markdown" | "text" = "markdown") {
  const element = document.createElement("div");
  element.innerHTML = renderToStaticMarkup(<ArtifactContent agentId="agent/one" content={content} attachments={attachments} format={format} />);
  return element;
}

describe("Markdown message rendering", () => {
  it("renders headings, emphasis, lists, quotes, rules, and literal code", () => {
    const element = render(`# Summary\n\n**Bold** and *italic*, with \`<script>\`.\n\n- First\n- Second\n\n1. Ordered\n\n> Quoted\n\n---\n\n\`\`\`js\nconst source = '<script>';\n\`\`\``);
    expect(element.querySelector("h1")?.textContent).toBe("Summary");
    expect(element.querySelector("strong")?.textContent).toBe("Bold");
    expect(element.querySelector("em")?.textContent).toBe("italic");
    expect(element.querySelectorAll("ul > li")).toHaveLength(2);
    expect(element.querySelector("ol > li")?.textContent).toBe("Ordered");
    expect(element.querySelector("blockquote")?.textContent).toContain("Quoted");
    expect(element.querySelector("hr")).not.toBeNull();
    expect(element.querySelector("pre code.language-js")?.textContent).toContain("const source = '<script>';");
    expect(element.querySelector("pre")?.tabIndex).toBe(0);
    expect(element.querySelector("script")).toBeNull();
  });

  it("renders GFM tables, checklists, strikethrough, and autolinks", () => {
    const element = render(`| Coin | Price |\n| --- | ---: |\n| BTC | $100 |\n\n- [x] Done\n- [ ] Pending\n\n~~Old~~ https://example.test/market`);
    expect(element.querySelectorAll("th")).toHaveLength(2);
    expect(element.querySelector("td")?.textContent).toBe("BTC");
    const region = element.querySelector('[role="region"][aria-label="Table"]');
    expect(region?.classList.contains("overflow-x-auto")).toBe(true);
    expect(region?.getAttribute("tabindex")).toBe("0");
    const checkboxes = element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]?.checked).toBe(true);
    expect(checkboxes[1]?.checked).toBe(false);
    expect([...checkboxes].every((checkbox) => checkbox.disabled)).toBe(true);
    expect(element.querySelector("del")?.textContent).toBe("Old");
    expect(element.querySelector("a")?.href).toBe("https://example.test/market");
  });

  it("keeps HTML and executable chart blocks inert", () => {
    const element = render(`<script>alert(1)</script>\n\n<img src="https://example.test/tracker" onerror="alert(1)">\n\n<iframe src="https://example.test"></iframe>\n\n\`\`\`mermaid\ngraph LR; A-->B;\n\`\`\``);
    expect(element.querySelector("script, img, iframe")).toBeNull();
    expect(element.textContent).toContain('<script>alert(1)</script>');
    expect(element.querySelector("pre code.language-mermaid")?.textContent).toContain("graph LR");
  });

  it.each([
    "javascript:alert%281%29", "JaVaScRiPt:alert%281%29", "jav&#x61;script:alert%281%29",
    "java&#x09;script:alert%281%29", "data:text/html,test", "vbscript:msgbox%281%29", "file:///etc/passwd", "ftp://example.test/file",
  ])("does not create an active link for %s", (url) => {
    const element = render(`[Unsafe](${url})`);
    expect(element.querySelector("a[href]")).toBeNull();
    expect(element.textContent).toContain("Unsafe");
  });

  it("allows web, email, and relative links with safe new-tab behavior", () => {
    const element = render("[Secure](https://example.test) [Web](http://example.test) [Email](mailto:person@example.test) [Local](/agents) [Section](#summary)");
    const links = [...element.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://example.test", "http://example.test", "mailto:person@example.test", "/agents", "#summary"]);
    expect(links.slice(0, -1).every((link) => link.target === "_blank" && link.rel === "noopener noreferrer")).toBe(true);
    expect(links.at(-1)?.hasAttribute("target")).toBe(false);
  });

  it("blocks all external, relative, and data image sources, including references", () => {
    const element = render(`![Remote](https://example.test/tracker.png)\n![Relative](/api/private/image)\n![Data](data:image/png;base64,AAAA)\n![Reference][remote]\n\n[remote]: https://example.test/reference.png`);
    expect(element.querySelector("img")).toBeNull();
    expect(element.textContent).toContain("Remote");
    expect(element.textContent).toContain("Reference");
    expect(element.querySelector('[src], link[rel="preload"]')).toBeNull();
  });

  it("preserves artifact downloads in prose and Markdown links without changing code", () => {
    const element = render(`**Report:** artifact:${id}, then artifact:${otherId}.\n\n[Named report](artifact:${id})\n\n\`artifact:${id}\`\n\n\`\`\`text\nartifact:${id}\n\`\`\``, [{ id, title: "Saved report", mediaType: "text/markdown" }]);
    const links = [...element.querySelectorAll("a")];
    expect(links).toHaveLength(3);
    expect(links[0]?.textContent).toBe("Saved report");
    expect(links[1]?.textContent).toBe(`Artifact ${otherId}`);
    expect(links[2]?.textContent).toBe("Named report");
    expect(links.every((link) => link.hasAttribute("download"))).toBe(true);
    expect(links[0]?.getAttribute("href")).toBe(`/api/agents/agent%2Fone/artifacts/${id}/content`);
    expect(element.querySelectorAll("code a")).toHaveLength(0);
  });

  it("embeds only resolved image artifacts and leaves other artifacts as downloads", () => {
    const element = render(`![Chart](artifact:${id})\n![Report](artifact:${otherId})`, [
      { id, title: "Chart", mediaType: "image/png" },
      { id: otherId, title: "Report", mediaType: "text/markdown" },
    ]);
    const image = element.querySelector("img");
    expect(image?.getAttribute("src")).toBe(`/api/agents/agent%2Fone/artifacts/${id}/content?inline=1`);
    expect(image?.alt).toBe("Chart");
    expect(image?.getAttribute("loading")).toBe("lazy");
    expect(element.querySelectorAll("img")).toHaveLength(1);
    expect(element.querySelector("a[download]")?.textContent).toBe("Report");
  });

  it("supports reference-style artifacts and avoids nested links for linked images", () => {
    const element = render(`![Chart][chart]\n\n[![Missing](artifact:${otherId})](https://example.test/report)\n\n[chart]: artifact:${id}`, [{ id, title: "Chart", mediaType: "image/png" }]);
    expect(element.querySelector("img")?.getAttribute("src")).toContain(`${id}/content?inline=1`);
    expect(element.querySelectorAll("a")).toHaveLength(1);
    expect(element.querySelector("a")?.textContent).toBe("Missing");
  });

  it.each([
    '{\n  "market": "BTC",\n  "nested": { "value": 1 }\n}',
    'coin,price\nBTC,100\nETH,10',
    '# Literal heading\n**not bold**\n  indented text\n<script>inert</script>',
  ])("keeps non-Markdown artifact previews literal: %s", (content) => {
    const element = render(content, [], "text");
    expect(element.querySelector("pre")?.textContent).toBe(content);
    expect(element.querySelector("h1, strong, script, .chat-markdown")).toBeNull();
  });

  it("preserves unique, accessible footnote links through SSR hydration", async () => {
    const content = "One[^1]\n\n[^1]: A note";
    const view = <><ArtifactContent agentId="one" content={content} /><ArtifactContent agentId="one" content={content} /></>;
    const element = document.createElement("div");
    element.innerHTML = renderToString(view);
    document.body.append(element);
    const onRecoverableError = vi.fn();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    try {
      const ids = [...element.querySelectorAll("[id]")].map((node) => node.id);
      expect(new Set(ids).size).toBe(ids.length);
      const references = element.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]");
      expect(references).toHaveLength(2);
      expect(element.querySelectorAll("a[data-footnote-backref]")).toHaveLength(2);
      for (const link of element.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
        expect(document.getElementById(decodeURIComponent(link.hash.slice(1)))).not.toBeNull();
        expect(link.hasAttribute("target")).toBe(false);
      }
      for (const link of references) expect(document.getElementById(link.getAttribute("aria-describedby")!)).not.toBeNull();
      await act(async () => { root = hydrateRoot(element, view, { onRecoverableError }); });
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect([...element.querySelectorAll("[id]")].map((node) => node.id)).toEqual(ids);
    } finally {
      await act(async () => root?.unmount());
      element.remove();
    }
  });

  it("does not accept malformed artifact URLs or treat them as image sources", () => {
    const element = render(`[Other agent](artifact:../other/${id})\n![Invalid](artifact:${id}/extra)\n![Remote](https://example.test/artifact:${id})`);
    expect(element.querySelector("a[href], img")).toBeNull();
  });
});
