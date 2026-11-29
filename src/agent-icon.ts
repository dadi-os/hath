/**
 * Agent icons: a fixed catalogue of client-agnostic semantic keys. An agent's icon is chosen by an
 * agent (its creator in `spawn_agent`, later itself or its parent in `modify_agent_prompt`), never by
 * a person. Clients map every key to their own glyphs: Thaali to its web icon set, Khisso to SF
 * Symbols, each with a test that covers every key. Keys are only ever added, never renamed or
 * removed, since stored rows name them; a new key ships to both clients before it ships here, with a
 * version bump (see planner-ui-2026-11-15/agent-presence-contract.md).
 */

import { z } from "zod";

/** The catalogue's version, served by `GET /icons`; bumped whenever a key is added. */
export const AGENT_ICON_CATALOGUE_VERSION = 1;

/** Every icon key an agent may choose, in the order `GET /icons` serves them. */
export const AGENT_ICONS = [
  // work
  "briefcase",
  "building",
  "handshake",
  "chart",
  "target",
  "trophy",
  "megaphone",
  // study
  "graduation-cap",
  "book",
  "notebook",
  "flask",
  "calculator",
  "globe",
  "music",
  "palette",
  "leaf",
  // money
  "dollar",
  "wallet",
  "credit-card",
  "bank",
  // health
  "heart",
  "heart-pulse",
  "pill",
  "dumbbell",
  "stethoscope",
  "brain",
  "bed",
  "fork-knife",
  // home
  "house",
  "lightbulb",
  "key",
  "lock",
  "shield",
  "wrench",
  "gear",
  "cart",
  "gift",
  // time and talk
  "calendar",
  "clock",
  "envelope",
  "chat",
  "phone",
  "camera",
  "film",
  "gamepad",
  // travel
  "plane",
  "car",
  "map",
  "suitcase",
  "compass",
  // tech
  "code",
  "terminal",
  "server",
  "database",
  "rocket",
  "bug",
  "puzzle",
  "cloud",
  "sparkles",
  // people and things
  "person",
  "people",
  "star",
  "flag",
  "folder",
  "document",
  "magnifier",
  "checklist",
  "inbox",
  "paw",
  "sun",
  "flame",
  "bolt",
  "scale",
] as const;

/** One catalogue key. */
export type AgentIcon = (typeof AGENT_ICONS)[number];

/** The message a missing or unknown key gets, naming every valid key. */
export const AGENT_ICON_ERROR = `icon must be one of the catalogue keys: ${AGENT_ICONS.join(", ")}`;

/** A catalogue key; anything else (missing included) fails with {@link AGENT_ICON_ERROR}. */
export const agentIconSchema = z.enum(AGENT_ICONS, { errorMap: () => ({ message: AGENT_ICON_ERROR }) });

/** How an agent should choose, as the tools that take an icon describe it. */
export const AGENT_ICON_GUIDANCE =
  "The icon that names the agent's domain at a glance, from the catalogue (for a course, graduation-cap or the subject's own, such as flask or music; for money, dollar or wallet). Prefer one its siblings do not use when another fits.";

/** The JSON Schema the model sees for an icon parameter: the catalogue as an enum. */
export function agentIconInputSchema(description: string): Record<string, unknown> {
  return { type: "string", enum: [...AGENT_ICONS], description };
}
