import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { addPatientNote, getPatient, listPatients, setPatientInstructions, updatePatientDetails } from "../../patients/operator.js";

type OperatorPatientsRouteOptions = { db: Db; env: Env };

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });
const PatientParamsSchema = ClinicParamsSchema.extend({ patient_id: z.string().uuid() });

const FlagSchema = z.enum(["optin", "reminders_off", "unverified", "anonymized"]);

const PatientListItemSchema = z.object({
  id: z.string().uuid(),
  display_name: z.string(),
  phone: z.string().nullable(),
  visits: z.number(),
  no_shows: z.number(),
  last_visit: z.string().datetime().nullable(),
  flags: z.array(FlagSchema),
});

const VisitSchema = z.object({
  appointment_id: z.string().uuid(),
  starts_at: z.string().datetime(),
  state: z.string(),
  doctor_name: z.string().nullable(),
  service_name: z.string().nullable(),
  branch_name: z.string().nullable(),
  price_snapshot_egp: z.number().nullable(),
  ticket_number: z.number().nullable(),
});

const NoteSchema = z.object({
  id: z.string().uuid(),
  body: z.string(),
  author_role: z.string().nullable(),
  created_at: z.string().datetime(),
});

const PatientDetailSchema = z.object({
  id: z.string().uuid(),
  display_name: z.string(),
  dob: z.string().nullable(),
  gender: z.string().nullable(),
  phone: z.string().nullable(),
  flags: z.array(FlagSchema),
  visits: z.number(),
  no_shows: z.number(),
  last_visit: z.string().datetime().nullable(),
  upcoming: z
    .object({ appointment_id: z.string().uuid(), starts_at: z.string().datetime(), doctor_name: z.string().nullable() })
    .nullable(),
  dependents: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  history: z.array(VisitSchema),
  notes: z.array(NoteSchema).nullable(),
  instructions: z.object({ body: z.string(), updated_at: z.string().datetime() }).nullable(),
  can: z.object({
    edit: z.boolean(),
    change_phone: z.boolean(),
    erase: z.boolean(),
    notes_add: z.boolean(),
    instructions_write: z.boolean(),
  }),
});

const listRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/patients",
  tags: ["operator-patients"],
  request: { params: ClinicParamsSchema, query: z.object({ search: z.string().trim().max(120).optional() }) },
  responses: {
    200: {
      description: "Clinic patient roster (doctor own-scoped; phone gated by patient.view_phone)",
      content: { "application/json": { schema: z.object({ patients: z.array(PatientListItemSchema) }) } },
    },
  },
});

const detailRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/patients/{patient_id}",
  tags: ["operator-patients"],
  request: { params: PatientParamsSchema },
  responses: {
    200: { description: "Patient detail HUB (visit history, dependents, notes, instructions)", content: { "application/json": { schema: PatientDetailSchema } } },
  },
});

const UpdatePatientBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  gender: z.string().trim().max(40).nullable().optional(),
});

const NoteBodySchema = z.object({ body: z.string().trim().min(1).max(2000) });
const InstructionsBodySchema = z.object({ body: z.string().trim().min(1).max(2000) });

const updatePatientRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/patients/{patient_id}",
  tags: ["operator-patients"],
  request: { params: PatientParamsSchema, body: { content: { "application/json": { schema: UpdatePatientBodySchema } } } },
  responses: { 200: { description: "Patient details fixed (silent Category A)", content: { "application/json": { schema: z.object({ ok: z.boolean() }) } } } },
});

const addNoteRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/patients/{patient_id}/notes",
  tags: ["operator-patients"],
  request: { params: PatientParamsSchema, body: { content: { "application/json": { schema: NoteBodySchema } } } },
  responses: { 201: { description: "Internal note added (patient never sees it)", content: { "application/json": { schema: NoteSchema } } } },
});

const setInstructionsRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/patients/{patient_id}/instructions",
  tags: ["operator-patients"],
  request: { params: PatientParamsSchema, body: { content: { "application/json": { schema: InstructionsBodySchema } } } },
  responses: { 200: { description: "Patient-facing instructions saved (owner / own-doctor)", content: { "application/json": { schema: z.object({ body: z.string(), updated_at: z.string().datetime() }) } } } },
});

export function createOperatorPatientsRoute(options: OperatorPatientsRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(listRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    return context.json(await listPatients(options.db, account.user.id, params.clinic_id, query.search));
  });

  route.openapi(detailRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    return context.json(await getPatient(options.db, account.user.id, params.clinic_id, params.patient_id));
  });

  route.openapi(updatePatientRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await updatePatientDetails(options.db, account.user.id, params.clinic_id, params.patient_id, {
      name: body.name,
      dob: body.dob,
      gender: body.gender,
    });
    return context.json(result);
  });

  route.openapi(addNoteRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const note = await addPatientNote(options.db, account.user.id, params.clinic_id, params.patient_id, body.body);
    return context.json(note, 201);
  });

  route.openapi(setInstructionsRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await setPatientInstructions(options.db, account.user.id, params.clinic_id, params.patient_id, body.body);
    return context.json(result);
  });

  return route;

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }
}
