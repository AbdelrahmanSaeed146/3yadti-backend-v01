import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  DATABASE_RUNTIME_ROLE: z.string().min(1).default("app_runtime"),
  JWT_SECRET: z.string().min(16),
  OTP_DEV_CODE: z.string().regex(/^\d{6}$/).default("123456"),
  WHATSAPP_DELIVERY_MODE: z.enum(["ledger", "live"]).default("ledger"),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}
