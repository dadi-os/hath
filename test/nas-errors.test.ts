import assert from "node:assert/strict";
import { test } from "node:test";
import axios, { AxiosError } from "axios";
import { createNasClient } from "../src/nas/client.js";
import { testConfig } from "./helpers.js";

async function listTasksFailing(code: string): Promise<Error> {
  const adapter = axios.defaults.adapter;
  axios.defaults.adapter = async (config) => {
    throw new AxiosError(`simulated ${code}`, code, config);
  };
  try {
    const config = testConfig();
    const client = createNasClient({ ...config, nas: { ...config.nas, retry_attempts: 1 } });
    return await client.listTasks().then(
      () => assert.fail("listTasks resolved"),
      (err: Error) => err,
    );
  } finally {
    axios.defaults.adapter = adapter;
  }
}

test("a Nas call that times out is not reported as unreachable", async () => {
  assert.equal((await listTasksFailing("ECONNABORTED")).message, "Nas did not answer in time");
  assert.equal((await listTasksFailing("ETIMEDOUT")).message, "Nas did not answer in time");
});

test("a refused Nas connection is reported as unreachable", async () => {
  assert.equal((await listTasksFailing("ECONNREFUSED")).message, "Nas is unreachable");
});
