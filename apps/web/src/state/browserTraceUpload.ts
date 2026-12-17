import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";

const syncingViews = Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("web-syncing-primary-views"));

export function holdBrowserTraceUploads() {
  appAtomRegistry.set(syncingViews, appAtomRegistry.get(syncingViews) + 1);
  return () => appAtomRegistry.set(syncingViews, appAtomRegistry.get(syncingViews) - 1);
}

export function isBrowserTelemetryOptedIn(): boolean {
  const raw = (import.meta.env as Readonly<Record<string, string | boolean | undefined>>)
    .VITE_BATES_TELEMETRY_ENABLED;
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export const browserTraceUploadAtom = Atom.make((get) => {
  if (!isBrowserTelemetryOptedIn()) return null;
  const id = get(primaryEnvironmentIdAtom);
  if (id === null || get(syncingViews) > 0) return null;
  const connection = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(id)), () => null);
  if (connection?.phase !== "connected") return null;
  const config = get(environmentSession.initialConfigValueAtom(id));
  if (!config) return null;
  if (
    get(environmentShell.statusAtom(id)) !== "live" &&
    Option.isNone(get(environmentShell.stateValueAtom(id)).error)
  )
    return null;
  return config.observability.browserTraceUpload ?? null;
}).pipe(Atom.withLabel("web-browser-trace-upload"));
