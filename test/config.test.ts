/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import configText from "../wrangler.jsonc?raw";
import ciText from "../.github/workflows/ci.yml?raw";
import * as worker from "../src/index";

describe("CI workflow", () => {
  it("pins every action to a full commit", () => {
    const actions = [...ciText.matchAll(/uses: (.+)/g)].map(match => match[1]!);
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) expect(action).toMatch(/^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("gives the Cloudflare token only to steps that run wrangler against production", () => {
    const [beforeSteps, ...steps] = ciText.split(/^      - /m);
    const jobs = [beforeSteps, ...steps.map(step => step.split(/^  \w/m)[1] ?? "")];
    for (const job of jobs) expect(job).not.toContain("CLOUDFLARE_API_TOKEN");
    const holders = steps.filter(step => step.includes("CLOUDFLARE_API_TOKEN"));
    expect(holders.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step.includes("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}"), step)
        .toBe(/wrangler (secret put|deploy$)/m.test(step));
    }
  });
});

describe("deployment config", () => {
  it("pins the Cloudflare account", () => {
    const config = JSON.parse(configText.replace(/^\s*\/\/.*$/gm, ""));
    expect(config.account_id).toBe("a16be1f911ae0c715166f97c4af654eb");
  });

  it("serves the custom domain while keeping the workers.dev origin", () => {
    const config = JSON.parse(configText.replace(/^\s*\/\/.*$/gm, ""));
    expect(config.routes).toEqual([{ pattern: "api.cinnabar.gg", custom_domain: true }]);
    expect(config.workers_dev).toBe(true);
  });

  // workerd refuses to start a Worker whose entrypoint exports anything but handlers and classes.
  it("exports only handlers and classes from the entrypoint", () => {
    for (const [name, value] of Object.entries(worker)) {
      expect(typeof value === "function" || typeof (value as { fetch?: unknown })?.fetch === "function", name).toBe(true);
    }
  });
});
