import { afterEach, describe, expect, it, vi } from "@effect/vitest";

import { isBrowserTelemetryOptedIn } from "../state/browserTraceUpload";
import * as ClientTracer from "./clientTracer";
import { CLIENT_TRACING_RESOURCE, configureClientTracing } from "./clientTracing";

afterEach(() => {
  vi.unstubAllEnvs();
  ClientTracer.setDelegate(null);
});

describe("clientTracing", () => {
  it("keeps browser telemetry disabled by default and requires explicit opt-in", () => {
    expect(isBrowserTelemetryOptedIn()).toBe(false);

    vi.stubEnv("VITE_BATES_TELEMETRY_ENABLED", "false");
    expect(isBrowserTelemetryOptedIn()).toBe(false);

    vi.stubEnv("VITE_BATES_TELEMETRY_ENABLED", "1");
    expect(isBrowserTelemetryOptedIn()).toBe(true);

    vi.stubEnv("VITE_BATES_TELEMETRY_ENABLED", "true");
    expect(isBrowserTelemetryOptedIn()).toBe(true);
  });

  it("does not install a tracer delegate when browser telemetry is not opted in", async () => {
    await configureClientTracing();
    expect(ClientTracer.hasDelegate()).toBe(false);
  });

  it("uses bates-code resource metadata", () => {
    expect(CLIENT_TRACING_RESOURCE.serviceName).toBe("bates-code-web");
    expect(CLIENT_TRACING_RESOURCE.attributes["service.namespace"]).toBe("bates-code");
    expect(CLIENT_TRACING_RESOURCE.attributes["service.runtime"]).toBe("bates-web");
    expect(CLIENT_TRACING_RESOURCE.attributes["bates.client.surface"]).toMatch(/^(desktop|web)$/);
  });
});
