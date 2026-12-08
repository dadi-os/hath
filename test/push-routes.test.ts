import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pushDevices } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime/engine.js";
import { mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
  await resetRuntime(handle.sql, handle.db, config);
});

after(async () => {
  await handle.close();
});

async function appWith() {
  const nas = mockNas();
  const runtime = createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, config, log: silentLog });
  return buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, runtime });
}

const TOKEN = "AB".repeat(32);

test("POST /push/devices registers a token (lowercased), refreshes it on a repeat, and says whether push is on", async () => {
  await handle.db.delete(pushDevices);
  const app = await appWith();
  try {
    const first = await app.inject({ method: "POST", url: "/push/devices", payload: { token: TOKEN, environment: "sandbox", name: "iPhone" } });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { registered: true, push: config.env.apns ? "on" : "off" });
    const again = await app.inject({ method: "POST", url: "/push/devices", payload: { token: TOKEN, environment: "production", name: "iPhone 17" } });
    assert.equal(again.statusCode, 200);
    const rows = await handle.db.select().from(pushDevices);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]?.token, rows[0]?.environment, rows[0]?.name], [TOKEN.toLowerCase(), "production", "iPhone 17"]);
  } finally {
    await app.close();
  }
});

test("POST /push/devices refuses a token that is not hex and an unknown environment", async () => {
  const app = await appWith();
  try {
    const badToken = await app.inject({ method: "POST", url: "/push/devices", payload: { token: "not-a-token", environment: "sandbox", name: "x" } });
    assert.equal(badToken.statusCode, 422);
    const badEnv = await app.inject({ method: "POST", url: "/push/devices", payload: { token: TOKEN, environment: "staging", name: "x" } });
    assert.equal(badEnv.statusCode, 422);
  } finally {
    await app.close();
  }
});

test("DELETE /push/devices/:token forgets the device and is idempotent", async () => {
  const app = await appWith();
  try {
    await app.inject({ method: "POST", url: "/push/devices", payload: { token: TOKEN, environment: "sandbox", name: "iPhone" } });
    for (let i = 0; i < 2; i++) {
      const gone = await app.inject({ method: "DELETE", url: `/push/devices/${TOKEN}` });
      assert.equal(gone.statusCode, 200);
    }
    assert.equal((await handle.db.select().from(pushDevices)).length, 0);
  } finally {
    await app.close();
  }
});
