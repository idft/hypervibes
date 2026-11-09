import { createContext, memo, useContext, useId } from "react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PhrasingContent, Root } from "mdast";
import { SKIP, visit } from "unist-util-visit";

const artifactIdPattern = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const artifactUrl = new RegExp(`^artifact:(${artifactIdPattern})$`);

type Attachment = { id: string; title: string; mediaType: string };
const MarkdownLinkContext = createContext(false);

function ArtifactImage({ agentId, id, alt, attachment }: { agentId: string; id: string; alt?: string; attachment?: Attachment }) {
  const insideLink = useContext(MarkdownLinkContext);
  if (attachment?.mediaType.startsWith("image/")) return <img loading="lazy" className="my-3 max-h-[36rem] max-w-full rounded-lg object-contain" src={artifactContentUrl(agentId, id, true)} alt={alt || attachment.title} />;
  const label = attachment?.title ?? alt ?? `Artifact ${id}`;
  // A linked image already has a destination; never nest download anchors.
  return insideLink ? <>{label}</> : <a href={artifactContentUrl(agentId, id)} download>{label}</a>;
}

export function artifactContentUrl(agentId: string, id: string, inline = false) {
  return `/api/agents/${encodeURIComponent(agentId)}/artifacts/${encodeURIComponent(id)}/content${inline ? "?inline=1" : ""}`;
}

/** Link bare artifact references in prose, never inside code, HTML, or links. */
function remarkArtifactReferences() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (node.type !== "text" || index === undefined || !parent) return;
      const matches = [...node.value.matchAll(new RegExp(`artifact:${artifactIdPattern}(?![a-f0-9-])`, "g"))];
      if (matches.length === 0) return;
      const parts: PhrasingContent[] = [];
      let previous = 0;
      for (const match of matches) {
        if (match.index > previous) parts.push({ type: "text", value: node.value.slice(previous, match.index) });
        parts.push({ type: "link", url: match[0], children: [{ type: "text", value: match[0] }] });
        previous = match.index + match[0].length;
      }
      if (previous < node.value.length) parts.push({ type: "text", value: node.value.slice(previous) });
      parent.children.splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });
  };
}

function safeMarkdownUrl(url: string): string {
  if (artifactUrl.test(url)) return url;
  // Keep the library's safe defaults, narrowed to web links, email, and relative URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(url) && !/^(https?:|mailto:)/i.test(url)) return "";
  return defaultUrlTransform(url);
}

/** Raw HTML stays escaped. Only resolved, same-Agent image artifacts can load.
 * Reuse unchanged content so composer keystrokes do not run the Markdown parser.
 */
export const ArtifactContent = memo(function ArtifactContent({ agentId, content, attachments = [], format = "markdown" }: { agentId: string; content: string; attachments?: Attachment[]; format?: "markdown" | "text" }) {
  const prefix = `markdown-${useId().replace(/[^a-zA-Z0-9_-]/g, "_")}-`;
  const footnoteLabelId = `${prefix}footnote-label`;
  if (format === "text") return <pre className="whitespace-pre-wrap break-words text-sm text-zinc-300">{content}</pre>;
  const attachmentById = new Map(attachments.map((attachment) => [attachment.id, attachment]));
  return <div className="chat-markdown min-w-0 max-w-full text-sm text-zinc-300">
    <Markdown remarkPlugins={[remarkGfm, remarkArtifactReferences]} remarkRehypeOptions={{ clobberPrefix: prefix }} urlTransform={safeMarkdownUrl} components={{
      a: ({ href, children, node, ...props }) => {
        const id = href?.match(artifactUrl)?.[1];
        if (!href) return <>{children}</>;
        if (node?.properties.dataFootnoteRef) props["aria-describedby"] = footnoteLabelId;
        return <MarkdownLinkContext.Provider value={true}>{id
          ? <a {...props} href={artifactContentUrl(agentId, id)} download>{children === href ? attachmentById.get(id)?.title ?? `Artifact ${id}` : children}</a>
          : <a {...props} href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{children}</a>}
        </MarkdownLinkContext.Provider>;
      },
      h2: ({ id, className, children }) => <h2 id={id === "footnote-label" ? footnoteLabelId : id} className={className}>{children}</h2>,
      img: ({ src, alt }) => {
        const id = typeof src === "string" ? src.match(artifactUrl)?.[1] : undefined;
        if (!id) return <>{alt}</>;
        return <ArtifactImage agentId={agentId} id={id} alt={alt} attachment={attachmentById.get(id)} />;
      },
      table: ({ children }) => <div className="my-3 max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label="Table"><table>{children}</table></div>,
      pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
    }}>{content}</Markdown>
  </div>;
});
