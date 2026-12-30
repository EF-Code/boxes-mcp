// Shared libvirt/virsh connection constants.
//
// Both the lifecycle helpers (libvirt.ts) and the input/guest-agent helpers
// (input.ts, guestagent.ts) need to construct `virsh -c <uri> ...` argument
// arrays. Centralising the URI and the common prefix avoids drift between
// modules and keeps a single place that honours the LIBVIRT_URI env var.
//
// LIBVIRT_URI may contain a comma-separated list of URIs. Every URI is
// scanned when listing domains, and per-domain operations resolve the owning
// URI automatically. The default covers both the system connection
// (virt-manager) and the user session connection (GNOME Boxes).

import { AsyncLocalStorage } from "node:async_hooks";
import { sh } from "./exec.js";
import { requireCliIdentifier } from "./validation.js";
import { BoxesError } from "./errors.js";

export const VIRSH = "virsh";

function parseUris(raw: string | undefined): string[] {
  const uris = (raw || "")
    .split(",")
    .map(u => u.trim())
    .filter(Boolean);
  return uris.length > 0 ? [...new Set(uris)] : ["qemu:///system", "qemu:///session"];
}

export const URIS: string[] = parseUris(process.env.LIBVIRT_URI);

export const DEFAULT_URI = URIS[0];

/**
 * Build the common `virsh -c <uri>` argument prefix used by every command.
 */
export function commonArgs(): string[] {
  return ["-c", DEFAULT_URI];
}

export function commonArgsFor(uri: string): string[] {
  return ["-c", uri];
}

const domainUriCache = new Map<string, string>();
export interface DomainIdentity { uri: string; uuid: string }
const domainContext = new AsyncLocalStorage<DomainIdentity>();
export function withDomainIdentity<T>(identity: DomainIdentity, operation: () => Promise<T>): Promise<T> {
  return domainContext.run(identity, operation);
}

/**
 * Resolve which configured URI owns a domain. UUIDs are globally unique and
 * names are unique within a connection, so probing `dominfo` on each URI in
 * order is sufficient. Results are cached for the process lifetime.
 */
export async function resolveDomainUri(nameOrUuid: string): Promise<string> {
  requireCliIdentifier(nameOrUuid, "nameOrUuid");
  const pinned = domainContext.getStore();
  if (pinned?.uuid === nameOrUuid) return pinned.uri;
  const cached = domainUriCache.get(nameOrUuid);
  if (cached) return cached;
  for (const uri of URIS) {
    try {
      await sh(VIRSH, [...commonArgsFor(uri), "dominfo", nameOrUuid]);
      domainUriCache.set(nameOrUuid, uri);
      return uri;
    } catch {
      // not on this connection; try the next one
    }
  }
  return DEFAULT_URI;
}

/** Resolve a user-facing MCP target to a unique stable UUID for each call.
 * In particular, never fall back to the first URI for a missing VM, and never
 * let an ambiguous display name choose a different VM without the caller's say.
 */
export async function resolveStableDomain(nameOrUuid: string): Promise<DomainIdentity> {
  requireCliIdentifier(nameOrUuid, "nameOrUuid");
  const matches: { uri: string; uuid: string }[] = [];
  for (const uri of URIS) {
    try {
      const { stdout } = await sh(VIRSH, [...commonArgsFor(uri), "domuuid", nameOrUuid]);
      const uuid = stdout.trim().toLowerCase();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) continue;
      matches.push({ uri, uuid });
    } catch {
      // This URI does not currently resolve the requested identity.
    }
  }
  if (matches.length === 0) throw new BoxesError("DOMAIN_NOT_FOUND", "No configured libvirt connection resolved the requested domain");
  if (matches.length !== 1) {
    throw new BoxesError("DOMAIN_AMBIGUOUS", "The domain matches multiple libvirt connections; use a unique UUID or restrict LIBVIRT_URI");
  }
  const [{ uri, uuid }] = matches;
  return { uuid, uri };
}

export async function argsForDomain(nameOrUuid: string): Promise<string[]> {
  return commonArgsFor(await resolveDomainUri(nameOrUuid));
}
