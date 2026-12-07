/** Typed process config. The only module that reads the environment or config.toml. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import {
  DWAR_BASE_URL,
  GHAR_BASE_URL,
  HOST,
  LOG_LEVEL,
  NAS,
  PORT,
  YAAD_BASE_URL,
} from "./constants.js";

const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const tomlPath = join(serviceRoot, "config.toml");

const fileSchema = z.object({
  runtime: z.object({
    router_queue_timeout_ms: z.number().int().positive(),
    tool_debounce_base_ms: z.number().int().positive(),
    tool_debounce_max_ms: z.number().int().positive(),
    recovery_window_minutes: z.number().int().positive(),
    prompt_limit_tokens: z.number().int().positive(),
    prompt_margin_tokens: z.number().int().min(0),
    prompt_trim_tokens: z.number().int().min(0),
    wait_backoff_minutes: z.array(z.number().int().positive()).nonempty(),
  }).refine((runtime) => runtime.wait_backoff_minutes.every((minutes, i, all) => i === 0 || minutes >= all[i - 1]!), {
    message: "wait_backoff_minutes must not decrease",
  }).refine((runtime) => runtime.prompt_margin_tokens + runtime.prompt_trim_tokens < runtime.prompt_limit_tokens / 2, {
    message: "prompt_margin_tokens and prompt_trim_tokens must together stay under half of prompt_limit_tokens",
  }),
  dwar: z.object({
    timeout_ms: z.number().int().positive(),
    retry_attempts: z.number().int().positive(),
    backoff_ms: z.array(z.number().min(0)).nonempty(),
  }),
  yaad: z.object({
    timeout_ms: z.number().int().positive(),
    retry_attempts: z.number().int().positive(),
    backoff_ms: z.array(z.number().min(0)).nonempty(),
  }),
  ghar: z.object({
    timeout_ms: z.number().int().positive(),
    retry_attempts: z.number().int().positive(),
    backoff_ms: z.array(z.number().min(0)).nonempty(),
  }),
  nas: z.object({
    timeout_ms: z.number().int().positive(),
    retry_attempts: z.number().int().positive(),
    backoff_ms: z.array(z.number().min(0)).nonempty(),
  }),
  devices: z.object({
    timeout_ms: z.number().int().positive(),
  }),
  push: z.object({
    topic: z.string().min(1),
    timeout_ms: z.number().int().positive(),
    retry_attempts: z.number().int().positive(),
    backoff_ms: z.array(z.number().min(0)).nonempty(),
  }),
  files: z.object({
    dir: z.string().refine((dir) => dir.startsWith("/") && !dir.endsWith("/"), {
      message: "files.dir must be an absolute path without a trailing slash",
    }),
    cache_retention_days: z.number().int().positive(),
  }),
  schedule: z.object({
    tick_seconds: z.number().int().positive(),
  }),
});

export type FileConfig = z.infer<typeof fileSchema>;

/** The APNs credentials: the key's id, the Apple team and the `.p8` signing key's text. */
export type ApnsCredentials = { keyId: string; teamId: string; privateKey: string };

export type Config = {
  serviceRoot: string;
  env: {
    databaseUrl: string;
    /** The box's IANA zone from `TZ`, which also sets this process's local time. */
    timezone: string;
    dwarBaseUrl: string;
    yaadBaseUrl: string;
    gharBaseUrl: string;
    nasBaseUrl: string;
    host: string;
    port: number;
    logLevel: typeof LOG_LEVEL;
    /** Null when push is not set up: no `APNS_*` variable is set (see readApnsCredentials). */
    apns: ApnsCredentials | null;
  };
  runtime: FileConfig["runtime"];
  dwar: FileConfig["dwar"];
  yaad: FileConfig["yaad"];
  ghar: FileConfig["ghar"];
  nas: FileConfig["nas"];
  devices: FileConfig["devices"];
  push: FileConfig["push"];
  files: FileConfig["files"];
  schedule: FileConfig["schedule"];
};

export function loadFileConfig(): FileConfig {
  let raw: string;
  try {
    raw = readFileSync(tomlPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read config file ${tomlPath}: ${reason}`, { cause: err });
  }
  const parsed = fileSchema.safeParse(parseToml(raw));
  if (!parsed.success) {
    throw new Error(`invalid config.toml: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * The APNs credentials from `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_KEY_FILE` (the path of the `.p8` key).
 * None set means push is off, which Hath logs at startup; all three set means on.
 * @throws When only some are set, or the key file cannot be read.
 */
export function readApnsCredentials(env: NodeJS.ProcessEnv): ApnsCredentials | null {
  const names = ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_KEY_FILE"] as const;
  const missing = names.filter((name) => !env[name]);
  if (missing.length === names.length) {
    return null;
  }
  if (missing.length > 0) {
    throw new Error(`push needs ${names.join(", ")} together; missing ${missing.join(", ")}`);
  }
  const keyFile = env.APNS_KEY_FILE as string;
  let privateKey: string;
  try {
    privateKey = readFileSync(keyFile, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read APNS_KEY_FILE ${keyFile}: ${reason}`, { cause: err });
  }
  return { keyId: env.APNS_KEY_ID as string, teamId: env.APNS_TEAM_ID as string, privateKey };
}

let cached: Config | undefined;

/** Clear the memoized config (tests only). */
export function resetConfigCache(): void {
  cached = undefined;
}

/**
 * Load process config from config.toml and required env.
 * @throws When config.toml is invalid, DATABASE_URL is missing, TZ is missing or not an IANA zone, or the APNS_* variables are partly set.
 */
export function loadConfig(): Config {
  if (cached) {
    return cached;
  }
  const file = loadFileConfig();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  const timezone = process.env.TZ;
  if (!timezone) {
    throw new Error("TZ is required");
  }
  if (!Intl.supportedValuesOf("timeZone").includes(timezone)) {
    throw new Error(`TZ is not an IANA time zone: ${timezone}`);
  }
  cached = {
    serviceRoot,
    env: {
      databaseUrl,
      timezone,
      dwarBaseUrl: DWAR_BASE_URL,
      yaadBaseUrl: YAAD_BASE_URL,
      gharBaseUrl: GHAR_BASE_URL,
      nasBaseUrl: NAS,
      host: HOST,
      port: PORT,
      logLevel: LOG_LEVEL,
      apns: readApnsCredentials(process.env),
    },
    runtime: file.runtime,
    dwar: file.dwar,
    yaad: file.yaad,
    ghar: file.ghar,
    nas: file.nas,
    devices: file.devices,
    push: file.push,
    files: file.files,
    schedule: file.schedule,
  };
  return cached;
}
