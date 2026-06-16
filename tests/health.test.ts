import { describe, expect, it } from "vitest";

import { app } from "../src/app.js";

describe("health route", () => {
  it("returns service status and request id", async () => {
    const response = await app.request("/health", {
      headers: {
        "X-Request-Id": "req_test",
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Request-Id")).toBe("req_test");
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      service: "backend_3yadti",
    });
  });
});

