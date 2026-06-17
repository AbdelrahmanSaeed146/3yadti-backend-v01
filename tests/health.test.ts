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

  it("serves Swagger UI for the OpenAPI contract", async () => {
    const response = await app.request("/swagger/index.html");
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(body).toContain("/openapi.json");
    expect(body).toContain("SwaggerUIBundle");
  });
});
