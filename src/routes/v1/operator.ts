import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount, createOperatorClinic, listOperatorClinics } from "../../auth/service.js";
import { normalizePhoneToE164 } from "../../auth/phone.js";
import { EntitlementsSchema, PackageKeySchema, entitlementsResponse } from "../../billing/entitlements.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { accountUser, membershipResponse } from "./auth.js";

type OperatorRouteOptions = {
  db: Db;
  env: Env;
};

const SlugSchema = z
  .string()
  .min(2)
  .max(80)
  .transform((rawSlug) => rawSlug.trim().toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const ClinicSchema = z.object({
  membership_id: z.string().uuid().optional(),
  tenant_id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  role_key: z.string(),
  status: z.string(),
  package_key: PackageKeySchema,
  entitlements: EntitlementsSchema,
});

const OperatorAccountResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    display_name: z.string(),
    phone_e164: z.string(),
  }),
  memberships: z.array(ClinicSchema.extend({ membership_id: z.string().uuid() })),
});

const ClinicListResponseSchema = z.object({
  clinics: z.array(ClinicSchema.extend({ membership_id: z.string().uuid() })),
});

const CreateClinicSchema = z.object({
  display_name: z.string().trim().min(2).max(120),
  slug: SlugSchema,
  contact_phone: z
    .string()
    .optional()
    .transform((rawPhone, context) => {
      if (!rawPhone) {
        return undefined;
      }

      const phoneE164 = normalizePhoneToE164(rawPhone);

      if (!phoneE164) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid phone number" });
        return z.NEVER;
      }

      return phoneE164;
    }),
}).strict();

const getAccountRoute = createRoute({
  method: "get",
  path: "/operator/account",
  tags: ["operator"],
  responses: {
    200: {
      description: "Operator account and memberships",
      content: { "application/json": { schema: OperatorAccountResponseSchema } },
    },
  },
});

const listClinicsRoute = createRoute({
  method: "get",
  path: "/operator/clinics",
  tags: ["operator"],
  responses: {
    200: {
      description: "Operator clinic memberships",
      content: { "application/json": { schema: ClinicListResponseSchema } },
    },
  },
});

const createClinicRoute = createRoute({
  method: "post",
  path: "/operator/clinics",
  tags: ["operator"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateClinicSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Clinic shell created with owner membership",
      content: { "application/json": { schema: z.object({ clinic: ClinicSchema }) } },
    },
  },
});

export function createOperatorRoute(options: OperatorRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getAccountRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");

    return context.json({
      user: accountUser(account.user),
      memberships: membershipResponse(account.memberships),
    });
  });

  route.openapi(listClinicsRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");
    const clinics = await listOperatorClinics(options.db, account.user.id);

    return context.json({ clinics: membershipResponse(clinics) });
  });

  route.openapi(createClinicRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");
    const payload = context.req.valid("json");
    const clinic = await createOperatorClinic(options.db, withoutUndefined({
      userId: account.user.id,
      displayName: payload.display_name,
      slug: payload.slug,
      contactPhoneE164: payload.contact_phone,
    }));

    return context.json({ clinic: createdClinicResponse(clinic) }, 201);
  });

  return route;
}

function withoutUndefined<T extends Record<string, unknown>>(record: T) {
  return Object.fromEntries(Object.entries(record).filter(([, property]) => property !== undefined)) as {
    [Key in keyof T as undefined extends T[Key] ? Key : Key]: Exclude<T[Key], undefined>;
  };
}

function createdClinicResponse(clinic: Awaited<ReturnType<typeof createOperatorClinic>>) {
  return {
    tenant_id: clinic.id,
    slug: clinic.slug,
    display_name: clinic.displayName,
    role_key: clinic.roleKey,
    status: clinic.status,
    package_key: entitlementsResponse(clinic.packageKey).package_key,
    entitlements: entitlementsResponse(clinic.packageKey),
  };
}
