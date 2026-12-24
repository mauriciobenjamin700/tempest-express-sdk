/**
 * The full pattern of the route that answered a request, mounts included.
 *
 * Express knows the pattern only while the request travels: `req.route.path` leaves out
 * where the router is mounted, `req.baseUrl` holds the concrete text (`/tenants/42`) and
 * is put back when an error or `next()` leaves the router. Metrics and logs look when
 * the response is done, too late for both, so the values are observed as they are set.
 */

import type { Request } from "express";

/** The one name for everything no route answered, so strangers cannot add labels. */
const UNMATCHED = "(unmatched)";

/** Follows one request through the routers. */
interface RouteTracker {
  /** The pattern of the route, of the mount, or {@link UNMATCHED}. */
  pattern(): string;
}

const trackers = new WeakMap<Request, RouteTracker>();

/** Decode a path, or give it back when it is not valid encoding. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Turn the text a mount matched back into its pattern.
 *
 * Express does not keep the pattern, only the parameters it extracted. They are looked
 * up from the last to the first, whole segments before parts of one, and what remains is
 * literal. Literals are lowercased: mounts ignore case, and `/Api` and `/aPi` must not
 * become two labels.
 *
 * @param matched - The matched text, such as `/tenants/42`.
 * @param params - The parameters of the match.
 * @returns The pattern, such as `/tenants/:tenant`.
 */
function toPattern(matched: string, params: Request["params"]): string {
  let rest = decodePath(matched);
  let pattern = "";
  for (const [name, value] of Object.entries(params).reverse()) {
    const text = [value ?? ""].flat().join("/");
    if (!text) continue;
    const segment = `${rest}/`.lastIndexOf(`/${text}/`);
    const start = segment >= 0 ? segment + 1 : rest.lastIndexOf(text);
    if (start < 0) continue;
    pattern = `:${name}${rest.slice(start + text.length).toLowerCase()}${pattern}`;
    rest = rest.slice(0, start);
  }
  return rest.toLowerCase() + pattern;
}

/**
 * Start following a request, or return the tracker that already does.
 *
 * Call it before the routers run.
 *
 * @param req - The request.
 * @returns Its tracker.
 */
export function trackRoute(req: Request): RouteTracker {
  const existing = trackers.get(req);
  if (existing) return existing;

  let baseUrl = req.baseUrl;
  let route: unknown = req.route;
  let matched: string | null = null;
  const mounts = new Map([[baseUrl, toPattern(baseUrl, req.params)]]);
  const mount = (): string => mounts.get(baseUrl) ?? "";

  Object.defineProperties(req, {
    baseUrl: {
      configurable: true,
      enumerable: true,
      get: () => baseUrl,
      set(value: string) {
        if (value.length > baseUrl.length && value.startsWith(baseUrl)) {
          const added = toPattern(value.slice(baseUrl.length), req.params);
          mounts.set(value, mount() + added);
        }
        baseUrl = value;
      },
    },
    route: {
      configurable: true,
      enumerable: true,
      get: () => route,
      set(value: { path?: unknown } | undefined) {
        route = value;
        const path = String(value?.path ?? "");
        matched = path === "/" && mount() ? mount() : mount() + path;
      },
    },
  });

  const tracker: RouteTracker = {
    pattern: () => matched || mount() || UNMATCHED,
  };
  trackers.set(req, tracker);
  return tracker;
}
