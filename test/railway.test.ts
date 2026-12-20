import { readFileSync } from "node:fs";
import { createRailwayContext, project, type ServiceNode } from "railway/iac";
import { describe, expect, it } from "vitest";
import configuration from "../.railway/railway.js";

async function evaluate() {
  const ctx = createRailwayContext({ environment: "test", command: "plan" });
  const definition = await configuration(ctx, project);
  const resources = definition.resources!.flat();
  const services = resources.filter((r): r is ServiceNode => r.type === "service");
  expect(services).toHaveLength(1);
  return { app: services[0]!, volumes: resources.filter((r) => r.type === "volume") };
}

describe("Railway project template", () => {
  it("uses the tested Dockerfile, listener and health check with one replica", async () => {
    const { app } = await evaluate();
    expect(app.source).toMatchObject({ type: "github", repo: "schema-labs-ltd/agentbrain.tools", branch: "main" });
    expect(app.build).toEqual({ builder: "DOCKERFILE", dockerfilePath: "Dockerfile" });
    expect(app.deploy).toMatchObject({ numReplicas: 1, healthcheckPath: "/healthz" });
    expect(app.deploy?.startCommand).toBeUndefined();
    expect(app.deploy?.multiRegionConfig).toBeUndefined();
    expect(app.variables?.PORT).toEqual({ type: "literal", value: "8787" });
    const image = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
    expect(image).toContain("EXPOSE 8787");
    expect(image).toContain("/healthz");
    expect(image).toContain("USER node");
  });

  it("requires the attached volume at the database directory", async () => {
    const { app, volumes } = await evaluate();
    expect(volumes).toHaveLength(1);
    expect(app.deploy?.requiredMountPath).toBe("/data");
    expect(app.variables?.DATA_DIR).toEqual({ type: "literal", value: "/data" });
    expect(Object.values(app.volumeAttachments ?? {})).toEqual([
      expect.objectContaining({ volume: volumes[0]!.address, mountPath: "/data" }),
    ]);
  });

  it("gets the HTTPS origin and owner settings from Railway references", async () => {
    const { app } = await evaluate();
    expect(app.variables?.PUBLIC_URL).toEqual({ type: "literal", value: "https://${{RAILWAY_PUBLIC_DOMAIN}}" });
    for (const name of ["OWNER_EMAIL", "OWNER_PASSWORD"]) {
      expect(app.variables?.[name]).toEqual({ type: "sharedReference", name });
    }
  });
});
