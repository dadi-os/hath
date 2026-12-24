/**
 * The link a message uses to point at a file or folder on the box: `[name](box://<absolute path>)`.
 * The encoding matches the clients' (Thaali `boxLink.ts`): each path segment is percent-encoded,
 * parentheses included, which would end a Markdown link early.
 */

import { HathError } from "../errors.js";

/** The dadi home on the box, where uploads live. */
export const BOX_HOME = "/var/home/dadi";

/** The Inbox folder for uploads made in the month `now` falls in (local time), as `<home>/Inbox/<yyyy-mm>`. */
export function inboxFolder(now: Date): string {
  return `${BOX_HOME}/Inbox/${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/** encodeSegment is one path segment as a link carries it. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** boxLink is the Markdown link to the file at absolute `path`: its name as the text (brackets escaped) and its `box://` target. */
export function boxLink(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/[\\[\]]/g, "\\$&");
  return `[${name}](box://${path.split("/").map(encodeSegment).join("/")})`;
}

/** linkText is `name` as link text, brackets escaped. */
const linkText = (name: string): string => name.replace(/[\\[\]]/g, "\\$&");

/** linkTarget is the `scheme://` target for `id`, an id as Nas and Hath hand it out (no slash, no whitespace); anything else is a `invalid_link_id` error. */
function linkTarget(scheme: string, id: string): string {
  if (!/^[^\s/]+$/.test(id)) {
    throw new HathError(422, "invalid_link_id", `${JSON.stringify(id)} is not an id for a ${scheme}:// link`);
  }
  return `${scheme}://${encodeSegment(id)}`;
}

/** tabLink is the Markdown link to a tab of any kind (web, file, terminal, session) by its tree id `tab`: `title` as the text (brackets escaped) and its `tab://` target, as the clients parse it (Thaali `tabLink.ts`). */
export function tabLink(tab: string, title: string): string {
  return `[${linkText(title)}](${linkTarget("tab", tab)})`;
}

/** folderLink is the Markdown link to the workspace folder `folder` (its id), as the clients parse `folder://`. */
export function folderLink(folder: string, title: string): string {
  return `[${linkText(title)}](${linkTarget("folder", folder)})`;
}

/** workspaceLink is the Markdown link to the workspace `workspace` (its id), as the clients parse `workspace://`. */
export function workspaceLink(workspace: string, title: string): string {
  return `[${linkText(title)}](${linkTarget("workspace", workspace)})`;
}

/** agentLink is the Markdown link to the agent `agent` (its id, which is what list_agents returns), as the clients parse `agent://`. */
export function agentLink(agent: string, title: string): string {
  return `[${linkText(title)}](${linkTarget("agent", agent)})`;
}

/** tabId is the tab id in `handle`, a bare id or a `tab://<id>` link target; anything else is an `invalid_tab` error. */
export function tabId(handle: string): string {
  const id = handle.startsWith("tab://") ? handle.slice("tab://".length) : handle;
  if (!/^[^\s/:%]+$/.test(id)) {
    throw new HathError(422, "invalid_tab", `${JSON.stringify(handle)} is not a tab id or a tab:// link`);
  }
  return id;
}
