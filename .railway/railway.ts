import { defineRailway, github, project, service, volume } from "railway/iac";

// A complete project for a dedicated environment. Review the plan before applying it.
export default defineRailway((ctx) => {
  const data = volume("agentbrain-data");
  const app = service("agentbrain", {
    source: github("schema-labs-ltd/agentbrain.tools", { branch: "main" }),
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    replicas: 1,
    healthcheck: "/healthz",
    deploy: { requiredMountPath: "/data" },
    volumeMounts: { "/data": data },
    env: {
      PORT: "8787",
      DATA_DIR: "/data",
      PUBLIC_URL: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      OWNER_EMAIL: ctx.shared.OWNER_EMAIL!,
      OWNER_PASSWORD: ctx.shared.OWNER_PASSWORD!,
    },
  });
  return project("agentbrain", { resources: [app, data] });
});
