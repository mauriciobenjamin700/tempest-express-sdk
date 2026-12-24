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

/**
 * What stands for a mount whose pattern cannot be told, so its text never shows: one on
 * a regular expression, or one inside a `mergeParams` router that a function of the
 * application calls, out of reach of {@link stringMounts}.
 */
const UNKNOWN_MOUNT = "/(regex)";

/** What is read of the layers of an Express router: how each one matched last. */
interface Layer {
  readonly path?: string;
  readonly params?: Request["params"];
  readonly route?: unknown;
  readonly handle?: { readonly stack?: Layer[] };
}

/** What a mount on a string matched last, without a final slash. */
interface StringMount {
  readonly path: string;
  readonly params: Request["params"];
}

/** An application, as far as its layers go. */
interface AppLayers {
  readonly parent?: AppLayers;
  readonly router?: { readonly stack?: Layer[] };
}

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
 * Whether these are the parameters of a pattern written as a string.
 *
 * The router keeps those in an object without a prototype, and the groups of a regular
 * expression in a plain one. So are the ones a router with `mergeParams` put together,
 * which tell nothing.
 */
function comeFromString(params: Request["params"]): boolean {
  return Object.getPrototypeOf(params) === null;
}

/**
 * The string mounts that matched last, in the applications the request went through.
 *
 * What one of them matched is its literals and its parameters, so turning the parameters
 * back into names leaves nothing a client wrote.
 */
function stringMounts(req: Request): StringMount[] {
  const found: StringMount[] = [];
  const visited = new Set<Layer[]>();
  const visit = (stack: Layer[] | undefined): void => {
    if (!stack || visited.has(stack)) return;
    visited.add(stack);
    for (const layer of stack) {
      const { params, route } = layer;
      const path = layer.path?.replace(/\/$/, "");
      if (path && params && !route && comeFromString(params)) {
        found.push({ path, params });
      }
      visit(layer.handle?.stack);
    }
  };
  let app = req.app as AppLayers | undefined;
  while (app) {
    visit(app.router?.stack);
    app = app.parent;
  }
  return found;
}

/**
 * The pattern of the mount a request has just entered.
 *
 * @param req - The request, with the parameters of that mount.
 * @param matched - The text it matched.
 * @returns The pattern, or {@link UNKNOWN_MOUNT}.
 */
function enteredMount(req: Request, matched: string): string {
  const { params } = req;
  if (comeFromString(params)) return toPattern(matched, params);
  const mount = stringMounts(req).find(
    ({ path, params: own }) =>
      path === matched &&
      Object.entries(own).every(([name, value]) => params[name] === value),
  );
  return mount ? toPattern(matched, mount.params) : UNKNOWN_MOUNT;
}

/**
 * The pattern of the mounts a request was already under when it started being followed.
 *
 * Their parameters are gone from the request by then, so the text is put together from
 * what the mounts matched, the longest first.
 *
 * @param req - The request.
 * @returns The pattern, or {@link UNKNOWN_MOUNT} when a part of it is missing.
 */
function initialMounts(req: Request): string {
  let rest = req.baseUrl;
  if (!rest) return "";
  const mounts = stringMounts(req).sort((a, b) => b.path.length - a.path.length);
  let pattern = "";
  while (rest) {
    const mount = mounts.find(({ path }) => `${rest}/`.startsWith(`${path}/`));
    if (!mount) return UNKNOWN_MOUNT;
    pattern += toPattern(mount.path, mount.params);
    rest = rest.slice(mount.path.length);
  }
  return pattern;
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
  const mounts = new Map([[baseUrl, initialMounts(req)]]);
  const mount = (): string => mounts.get(baseUrl) ?? "";

  Object.defineProperties(req, {
    baseUrl: {
      configurable: true,
      enumerable: true,
      get: () => baseUrl,
      set(value: string) {
        if (value.length > baseUrl.length && value.startsWith(baseUrl)) {
          mounts.set(value, mount() + enteredMount(req, value.slice(baseUrl.length)));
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
