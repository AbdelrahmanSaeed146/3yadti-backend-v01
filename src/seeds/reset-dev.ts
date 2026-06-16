import "dotenv/config";

import { loadEnv } from "../config/env.js";

const env = loadEnv();

if (env.NODE_ENV === "production") {
  throw new Error("Refusing to reset a production database.");
}

if (process.env.ALLOW_DB_RESET !== "true") {
  console.log(
    JSON.stringify(
      {
        status: "skipped",
        message: "Dev reset skeleton is wired. Set ALLOW_DB_RESET=true after flow fixtures exist.",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

console.log(
  JSON.stringify(
    {
      status: "skipped",
      message: "No destructive reset has been implemented yet. Add table cleanup only with explicit fixture ownership.",
    },
    null,
    2,
  ),
);
