import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { createArrivalRoute } from "./arrival.js";
import { createAuthRoute } from "./auth.js";
import { createOperatorAuditRoute } from "./operator-audit.js";
import { createBookingRoute } from "./booking.js";
import { createManageRoute } from "./manage.js";
import { createOperatorRoute } from "./operator.js";
import { createOperatorBillingRoute } from "./operator-billing.js";
import { createOperatorBookingsRoute } from "./operator-bookings.js";
import { createOperatorOnboardingRoute } from "./operator-onboarding.js";
import { createOperatorPatientsRoute } from "./operator-patients.js";
import { createOperatorQueueRoute } from "./operator-queue.js";
import { createOperatorReportsRoute } from "./operator-reports.js";
import { createOperatorScheduleRoute } from "./operator-schedule.js";
import { createOperatorTodayRoute } from "./operator-today.js";
import { createOperatorWaitlistRoute } from "./operator-waitlist.js";
import { createPatientRoute } from "./patient.js";
import { createPublicDiscoveryRoute } from "./public-discovery.js";
import { createWaitlistRoute } from "./waitlist.js";
import { createWhatsAppWebhookRoute } from "./whatsapp-webhook.js";

type V1RouteOptions = {
  db?: Db;
  env?: Env;
};

const V1IndexResponseSchema = z.object({
  version: z.literal("v1"),
  status: z.literal("ready"),
});

const route = createRoute({
  method: "get",
  path: "/",
  tags: ["system"],
  responses: {
    200: {
      description: "Versioned API mount status",
      content: {
        "application/json": {
          schema: V1IndexResponseSchema,
        },
      },
    },
  },
});

export function createV1Route(options: V1RouteOptions = {}) {
  const v1Route = new OpenAPIHono().openapi(route, (c) => c.json({ version: "v1", status: "ready" }));

  if (options.db && options.env) {
    v1Route.route("/", createAuthRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorBillingRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorOnboardingRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorTodayRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorQueueRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorBookingsRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorScheduleRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorPatientsRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorWaitlistRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorReportsRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createOperatorAuditRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createPublicDiscoveryRoute({ db: options.db }));
    v1Route.route("/", createBookingRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createPatientRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createManageRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createWaitlistRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createArrivalRoute({ db: options.db, env: options.env }));
    v1Route.route("/", createWhatsAppWebhookRoute({ env: options.env }));
  }

  return v1Route;
}

export const v1Route = createV1Route();
