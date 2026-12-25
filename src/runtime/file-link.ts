/**
 * The link a message uses to point at a file or folder on the box: `[name](file://<absolute path>)`.
 * The encoding matches the clients' (Thaali `fileLink.ts`): each path segment is percent-encoded,
 * parentheses included, which would end a Markdown link early.
 */

import { HathError } from "../errors.js";

/** Ankur's home on the box, where uploads live. */
export const FILES_HOME = "/var/home/ankur";

/** The Inbox folder for uploads made in the month `now` falls in (local time), as `<home>/Inbox/<yyyy-mm>`. */
export function inboxFolder(now: Date): string {
  return `${FILES_HOME}/Inbox/${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/** encodeSegment is one path segment as a link carries it. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** fileLink is the Markdown link to the file at absolute `path`: its name as the text (brackets escaped) and its `file://` target. */
export function fileLink(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/[\\[\]]/g, "\\$&");
  return `[${name}](file://${path.split("/").map(encodeSegment).join("/")})`;
}

/** linkedPath is the absolute path `target` names: a `file://` link target decoded, or `target` itself when it is not one; a target that does not decode is an `invalid_file_link` error. */
export function linkedPath(target: string): string {
  if (!target.startsWith("file://")) {
    return target;
  }
  try {
    return decodeURIComponent(target.slice("file://".length));
  } catch {
    throw new HathError(422, "invalid_file_link", `${JSON.stringify(target)} is not a file:// link`);
  }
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
