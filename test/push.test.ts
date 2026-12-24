import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { readApnsCredentials } from "../src/config.js";
import { ApnsClient } from "../src/push/apns.js";
import { alertPush, clearPush, PushNotifier, type PushDeviceStore } from "../src/push/notifier.js";
import { EventBus } from "../src/runtime/events.js";
import { startNotifications } from "../src/runtime/notifications.js";
import { silentLog } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const credentials = { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
const at = "2026-12-07T12:00:00.000Z";
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

type Seen = { token: string; headers: IncomingHttpHeaders; body: { aps: Record<string, unknown> } & Record<string, unknown> };
const seen: Seen[] = [];
/** The status and reason the fake APNs answers per token. */
const answers = new Map<string, { status: number; reason?: string }>();
let server: Http2Server;
let url: string;

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const token = (req.url ?? "").replace("/3/device/", "");
      seen.push({ token, headers: req.headers, body: JSON.parse(raw) });
      const answer = answers.get(token) ?? { status: 200 };
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.reason ? JSON.stringify({ reason: answer.reason }) : "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function client(): ApnsClient {
  return new ApnsClient({ credentials, topic: "com.dadi.khisso", timeoutMs: 2000, hosts: { sandbox: url, production: url } });
}

function store(tokens: string[]): PushDeviceStore & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    list: async () => tokens.map((token) => ({ token, environment: "sandbox" as const, name: `phone-${token[0]}` })),
    remove: async (token) => {
      removed.push(token);
    },
  };
}

test("the provider token is an ES256 JWT with the key id and team, reused within its lifetime and renewed after", () => {
  let now = 1_800_000_000_000;
  const c = new ApnsClient({ credentials, topic: "t", timeoutMs: 1, now: () => now });
  const first = c.providerToken();
  const [header, claims, signature] = first.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "ES256", kid: "KEY1234567" });
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url").toString()), { iss: "TEAM123456", iat: 1_800_000_000 });
  const ok = createVerify("SHA256").update(`${header}.${claims}`).verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  assert.equal(ok, true);
  now += 39 * 60_000;
  assert.equal(c.providerToken(), first);
  now += 2 * 60_000;
  assert.notEqual(c.providerToken(), first);
  c.close();
});

test("send posts the payload with APNs' headers and reports success", async () => {
  seen.length = 0;
  const c = client();
  const outcome = await c.send(TOKEN_A, "sandbox", alertPush({ type: "notification", kind: "message", id: "x:1", agent_id: "finance-specialist", seq: 1, text: "hi", at }));
  assert.deepEqual(outcome, { ok: true });
  const [request] = seen;
  assert.equal(request?.token, TOKEN_A);
  assert.equal(request?.headers["apns-topic"], "com.dadi.khisso");
  assert.equal(request?.headers["apns-push-type"], "alert");
  assert.match(String(request?.headers.authorization), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(request?.body.agent_id, "finance-specialist");
  c.close();
});

test("the alert carries ids and a placeholder, never the message text", () => {
  const push = alertPush({ type: "notification", kind: "message", id: "x:1", agent_id: "finance-specialist", seq: 4, text: "the secret words", at });
  assert.equal(JSON.stringify(push).includes("secret"), false);
  assert.equal(push.payload.aps && (push.payload.aps as Record<string, unknown>)["thread-id"], "finance-specialist");
  assert.equal((push.payload.aps as Record<string, unknown>)["mutable-content"], 1);
});

test("a dead token is reported gone; other refusals are not", async () => {
  const c = client();
  answers.set(TOKEN_A, { status: 410, reason: "Unregistered" });
  answers.set(TOKEN_B, { status: 400, reason: "BadDeviceToken" });
  answers.set("c".repeat(64), { status: 403, reason: "InvalidProviderToken" });
  assert.deepEqual(await c.send(TOKEN_A, "sandbox", clearPush({ type: "thread_read", agent_id: "a", read_seq: 1, unread: 0, at })), { ok: false, gone: true, status: 410, reason: "Unregistered" });
  assert.equal((await c.send(TOKEN_B, "sandbox", clearPush({ type: "thread_read", agent_id: "a", read_seq: 1, unread: 0, at }))).ok, false);
  const refused = await c.send("c".repeat(64), "sandbox", clearPush({ type: "thread_read", agent_id: "a", read_seq: 1, unread: 0, at }));
  assert.deepEqual(refused, { ok: false, gone: false, status: 403, reason: "InvalidProviderToken" });
  answers.clear();
  c.close();
});

function wire(devices: PushDeviceStore) {
  const events = new EventBus(silentLog);
  startNotifications(events);
  const logged: Array<Record<string, unknown>> = [];
  const log = { error: (o: unknown) => logged.push(o as Record<string, unknown>), info() {}, warn: (o: unknown) => logged.push(o as Record<string, unknown>) };
  const apns = client();
  const notifier = new PushNotifier({ devices, apns, events, log, retryAttempts: 3, backoffMs: [0, 0, 0], sleep: async () => {} });
  notifier.start();
  return { events, notifier, apns, logged };
}

const agentMessage = { type: "message" as const, agent_id: "finance-specialist", from_agent_id: "finance-specialist", to_agent_id: null, content: "Rent posted.", seq: 9, at };

test("a notification goes to every registered phone, and a dead token is removed", async () => {
  seen.length = 0;
  answers.set(TOKEN_B, { status: 410, reason: "Unregistered" });
  const devices = store([TOKEN_A, TOKEN_B]);
  const { events, notifier, apns, logged } = wire(devices);
  events.emit(agentMessage);
  await notifier.settled();
  assert.deepEqual(seen.map((s) => s.token).sort(), [TOKEN_A, TOKEN_B]);
  assert.deepEqual(devices.removed, [TOKEN_B]);
  assert.equal(logged[0]?.code, "push_token_gone");
  answers.clear();
  apns.close();
});

test("reading a notified thread sends one clearing push; reading an unnotified thread sends nothing", async () => {
  seen.length = 0;
  const { events, notifier, apns } = wire(store([TOKEN_A]));
  events.emit({ type: "thread_read", agent_id: "finance-specialist", read_seq: 9, unread: 0, at });
  await notifier.settled();
  assert.equal(seen.length, 0);
  events.emit(agentMessage);
  await notifier.settled();
  events.emit({ type: "thread_read", agent_id: "finance-specialist", read_seq: 9, unread: 0, at });
  events.emit({ type: "thread_read", agent_id: "finance-specialist", read_seq: 9, unread: 0, at });
  await notifier.settled();
  const kinds = seen.map((s) => s.headers["apns-push-type"]);
  assert.deepEqual(kinds, ["alert", "background"]);
  assert.deepEqual(seen[1]?.body.clear, { agent_id: "finance-specialist", read_seq: 9 });
  apns.close();
});

test("a server error is retried, then logged and dropped without reaching the runtime", async () => {
  seen.length = 0;
  answers.set(TOKEN_A, { status: 503, reason: "ServiceUnavailable" });
  const { events, notifier, apns, logged } = wire(store([TOKEN_A]));
  events.emit(agentMessage);
  await notifier.settled();
  assert.equal(seen.length, 3);
  assert.equal(logged.at(-1)?.code, "push_refused");
  answers.clear();
  apns.close();
});

test("APNS_* variables: none set is off, all set reads the key, some set is an error", () => {
  assert.equal(readApnsCredentials({}), null);
  assert.throws(() => readApnsCredentials({ APNS_KEY_ID: "k" }), /APNS_KEY_FILE, APNS_TEAM_ID|missing/);
  assert.throws(() => readApnsCredentials({ APNS_KEY_ID: "k", APNS_TEAM_ID: "t", APNS_KEY_FILE: "/nonexistent/key.p8" }), /cannot read APNS_KEY_FILE/);
});

test("a plan's alert carries its id, collapses repeats, and leaves the words on the box", () => {
  const push = alertPush({ type: "notification", kind: "plan_soon", id: "plan:p1:1796645370", plan_id: "p1", starts_at: at, title: "Office hours", text: "Starts in 10 min", at });
  assert.equal(push.collapseId, "plan:p1:1796645370");
  assert.deepEqual([push.payload.notification_id, push.payload.kind], ["plan:p1:1796645370", "plan_soon"]);
  assert.equal(JSON.stringify(push.payload).includes("Office hours"), false);
});
