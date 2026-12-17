import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import type { Db, Sql } from "./db/client.js";
import type { DwarClient } from "./dwar/client.js";
import type { GharClient } from "./ghar/client.js";
import type { NasClient } from "./nas/client.js";
import type { YaadClient } from "./yaad/client.js";
import { HathError } from "./errors.js";
import { registerRequestLogging } from "./logging.js";
import { createRuntime, type Runtime } from "./runtime/engine.js";
import { hydrateTranscript } from "./db/messages.js";
import { readAgentStatuses, reconcileAgentWorkspaces } from "./runtime/agent-workspaces.js";
import { reportLostAsync } from "./runtime/async.js";
import { recoverInterruptedWork } from "./runtime/recovery.js";
import { registerV1 } from "./routers/index.js";
import { ApnsClient } from "./push/apns.js";
import { PushNotifier, pushDeviceStore } from "./push/notifier.js";

declare module "fastify" {
  interface FastifyInstance {
    config: Config;
    db: Db;
    sql: Sql;
    dwar: DwarClient;
    yaad: YaadClient;
    ghar: GharClient;
    nas: NasClient;
    runtime: Runtime;
  }
}

/** Build the Hath Fastify app with nas-aligned request logging. */
export async function buildApp(
  config: Config,
  deps: {
    db: Db;
    sql: Sql;
    dwar: DwarClient;
    yaad: YaadClient;
    ghar: GharClient;
    nas: NasClient;
    runtime?: Runtime;
  },
): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: 16 * 1024 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    logger: {
      level: config.env.logLevel,
      base: { service: "hath" },
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      formatters: {
        level(label) {
          return { level: label };
        },
      },
    },
  });
  await registerRequestLogging(app);
  const runtime =
    deps.runtime ??
    createRuntime({
      db: deps.db,
      dwar: deps.dwar,
      yaad: deps.yaad,
      ghar: deps.ghar,
      nas: deps.nas,
      config,
      log: app.log,
    });
  if (!deps.runtime) {
    await hydrateTranscript(deps.db, runtime.transcript);
    await recoverInterruptedWork({
      ...runtime.deliver,
      log: app.log,
      recoveryWindowMinutes: config.runtime.recovery_window_minutes,
    });
    await reportLostAsync(runtime.deliver);
  }
  app.decorate("config", config);
  app.decorate("db", deps.db);
  app.decorate("sql", deps.sql);
  app.decorate("dwar", deps.dwar);
  app.decorate("yaad", deps.yaad);
  app.decorate("ghar", deps.ghar);
  app.decorate("nas", deps.nas);
  app.decorate("runtime", runtime);
  runtime.scheduler.start();
  if (!deps.runtime) {
    runtime.helperReports.start();
    void reconcileAgentWorkspaces({ readAgents: readAgentStatuses(deps.db), nas: deps.nas, log: app.log });
  }
  const apnsCredentials = config.env.apns;
  const apns = apnsCredentials
    ? new ApnsClient({ credentials: apnsCredentials, topic: config.push.topic, timeoutMs: config.push.timeout_ms })
    : null;
  const pushNotifier = apns
    ? new PushNotifier({
        devices: pushDeviceStore(deps.db),
        apns,
        events: runtime.events,
        log: app.log,
        retryAttempts: config.push.retry_attempts,
        backoffMs: config.push.backoff_ms,
      })
    : null;
  if (pushNotifier) {
    pushNotifier.start();
    app.log.info({ topic: config.push.topic }, "push notifications on");
  } else {
    app.log.info("push notifications off: no APNS_* variables set");
  }
  app.addHook("onClose", async () => {
    runtime.scheduler.stop();
    runtime.helperReports.stop();
    pushNotifier?.stop();
    apns?.close();
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof HathError) {
      request.log.warn(
        { code: err.type, request_id: request.requestId, status: err.statusCode },
        err.message,
      );
      return reply.status(err.statusCode).send({
        error: { type: err.type, message: err.message },
      });
    }
    const statusCode =
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      typeof err.statusCode === "number"
        ? err.statusCode
        : 500;
    const message = err instanceof Error ? err.message : "internal error";
    if (statusCode >= 400 && statusCode < 500) {
      request.log.warn(
        { code: "invalid_request", request_id: request.requestId, status: statusCode },
        message,
      );
      return reply.status(statusCode).send({
        error: { type: "invalid_request", message },
      });
    }
    request.log.error(
      { code: "internal_error", request_id: request.requestId, status: 500, err },
      "internal error",
    );
    return reply.status(500).send({
      error: { type: "internal_error", message: "internal error" },
    });
  });

  /** Process start ISO — process identity only; not a chat epoch. */
  const startedAt = new Date().toISOString();
  app.get("/health", async () => ({ status: "ok", started_at: startedAt }));
  await app.register(registerV1);
  return app;
}
