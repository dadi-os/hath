/** The APNs HTTP/2 provider client: token-based auth (an ES256 JWT), one send per device. */

import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import type { ApnsCredentials } from "../config.js";

export type ApnsEnvironment = "sandbox" | "production";

/** The APNs host for each environment. */
export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** Apple asks for a new provider token no more often than every 20 minutes and rejects one older than an hour. */
const TOKEN_TTL_MS = 40 * 60 * 1000;

/** What a notification is to the phone: shown to the user, or run silently by the app. */
export type ApnsPushType = "alert" | "background";

export type ApnsPush = {
  type: ApnsPushType;
  /** The JSON body: `aps` plus any keys the app reads. */
  payload: Record<string, unknown>;
  /** APNs shows one notification per collapse id; 64 bytes at most. */
  collapseId?: string;
};

/**
 * The result of one send. `gone` is APNs saying the token is dead (410, or 400 BadDeviceToken /
 * DeviceTokenNotForTopic), so the caller deletes it; `failed` is anything else, with APNs' reason.
 */
export type ApnsOutcome = { ok: true } | { ok: false; gone: boolean; status: number; reason: string };

export type ApnsOptions = {
  credentials: ApnsCredentials;
  topic: string;
  timeoutMs: number;
  /** Replaces the APNs hosts (tests point both at a local server). */
  hosts?: Record<ApnsEnvironment, string>;
  now?: () => number;
};

const DEAD_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** An APNs provider connection per environment, kept open and reopened when it closes. */
export class ApnsClient {
  private readonly key: KeyObject;
  private readonly hosts: Record<ApnsEnvironment, string>;
  private readonly now: () => number;
  private readonly sessions = new Map<ApnsEnvironment, ClientHttp2Session>();
  private jwt: { value: string; issuedAt: number } | null = null;

  constructor(private readonly opts: ApnsOptions) {
    this.key = createPrivateKey(opts.credentials.privateKey);
    this.hosts = opts.hosts ?? APNS_HOSTS;
    this.now = opts.now ?? Date.now;
  }

  /** The provider token: header and claims signed with the key, reused for 40 minutes. */
  providerToken(): string {
    const at = this.now();
    if (this.jwt && at - this.jwt.issuedAt < TOKEN_TTL_MS) {
      return this.jwt.value;
    }
    const header = base64url(JSON.stringify({ alg: "ES256", kid: this.opts.credentials.keyId }));
    const claims = base64url(JSON.stringify({ iss: this.opts.credentials.teamId, iat: Math.floor(at / 1000) }));
    const signature = createSign("SHA256").update(`${header}.${claims}`).sign({ key: this.key, dsaEncoding: "ieee-p1363" });
    const value = `${header}.${claims}.${base64url(signature)}`;
    this.jwt = { value, issuedAt: at };
    return value;
  }

  /**
   * Send one notification to one device token.
   * @throws When the connection fails or APNs does not answer in time; an APNs refusal is an outcome, not a throw.
   */
  async send(token: string, environment: ApnsEnvironment, push: ApnsPush): Promise<ApnsOutcome> {
    const session = this.session(environment);
    const body = JSON.stringify(push.payload);
    return await new Promise<ApnsOutcome>((resolve, reject) => {
      const request = session.request({
        [constants.HTTP2_HEADER_METHOD]: "POST",
        [constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
        authorization: `bearer ${this.providerToken()}`,
        "apns-topic": this.opts.topic,
        "apns-push-type": push.type,
        "apns-priority": push.type === "alert" ? "10" : "5",
        ...(push.collapseId === undefined ? {} : { "apns-collapse-id": push.collapseId }),
      });
      request.setTimeout(this.opts.timeoutMs, () => {
        request.close(constants.NGHTTP2_CANCEL);
        reject(new Error(`APNs did not answer within ${this.opts.timeoutMs} ms`));
      });
      let status = 0;
      let text = "";
      request.on("response", (headers) => {
        status = Number(headers[constants.HTTP2_HEADER_STATUS]);
      });
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        text += chunk;
      });
      request.on("error", reject);
      request.on("end", () => {
        if (status === 200) {
          resolve({ ok: true });
          return;
        }
        let reason = "";
        try {
          reason = (JSON.parse(text) as { reason?: string }).reason ?? "";
        } catch {
          reason = text;
        }
        resolve({ ok: false, gone: status === 410 || DEAD_REASONS.has(reason), status, reason });
      });
      request.end(body);
    });
  }

  /** Close the open connections. */
  close(): void {
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
  }

  private session(environment: ApnsEnvironment): ClientHttp2Session {
    const open = this.sessions.get(environment);
    if (open && !open.closed && !open.destroyed) {
      return open;
    }
    const session = connect(this.hosts[environment]);
    session.on("error", () => {
      this.sessions.delete(environment);
    });
    session.on("close", () => {
      if (this.sessions.get(environment) === session) {
        this.sessions.delete(environment);
      }
    });
    session.unref();
    this.sessions.set(environment, session);
    return session;
  }
}
