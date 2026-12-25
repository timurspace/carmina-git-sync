/** Pure, intentionally narrow Bases projection. YAML parsing/IO are performed by Obsidian. */
export const CANONICAL_CATALOG = "90_Индексы/Каталог Carmina.base";
export const LOCAL_CATALOG = "90_Индексы/Каталог Carmina — локальный.base";

type Obj = Record<string, unknown>;
type SortEntry = { property: string; direction: "ASC" | "DESC" };
type View = Obj & { name: string; type: string; sort?: SortEntry[] };
type Catalog = Obj & { views: View[] };

function object(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Obsidian may rewrite note.author as author in view-level property references. */
function property(value: string): string {
  return value.includes(".") ? value : "note." + value;
}

function sortOf(view: View): SortEntry[] {
  return view.sort ?? [];
}

function catalog(value: unknown): Catalog {
  if (!object(value) || !Array.isArray(value.views)) throw new Error("Invalid Bases configuration");
  const names = new Set<string>();
  for (const view of value.views) {
    if (!object(view) || typeof view.name !== "string" || !view.name ||
        typeof view.type !== "string" || names.has(view.name)) {
      throw new Error("Bases views must have unique, nonempty names and types");
    }
    names.add(view.name);
    if ("sort" in view && (!Array.isArray(view.sort) || view.sort.some((s: unknown) =>
      !object(s) || Object.keys(s).some(k => k !== "property" && k !== "direction") ||
      typeof s.property !== "string" || !s.property ||
      (s.direction !== "ASC" && s.direction !== "DESC")))) {
      throw new Error("Unsupported Bases sort configuration in " + view.name);
    }
  }
  return clone(value) as Catalog;
}

/** Deterministic comparison, ignoring YAML formatting/key order, never array order. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (object(value)) {
    return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "undefined";
}

function normalized(value: unknown, includeSort: boolean): Catalog {
  const result = catalog(value);
  for (const view of result.views) {
    // Only documented note-property shorthand is equivalent in these fields.
    if (Array.isArray(view.order)) view.order = view.order.map(
      p => typeof p === "string" ? property(p) : p);
    if (object(view.groupBy) && typeof view.groupBy.property === "string") {
      view.groupBy.property = property(view.groupBy.property);
    }
    if (includeSort) view.sort = sortOf(view).map(s => ({ ...s, property: property(s.property) }));
    else delete view.sort;
  }
  return result;
}

export function sameCatalogStructure(a: unknown, b: unknown): boolean {
  return stable(normalized(a, false)) === stable(normalized(b, false));
}

export function sameCatalog(a: unknown, b: unknown): boolean {
  return stable(normalized(a, true)) === stable(normalized(b, true));
}

function sameSort(a: View, b: View): boolean {
  return stable(sortOf(a).map(s => ({ ...s, property: property(s.property) }))) ===
    stable(sortOf(b).map(s => ({ ...s, property: property(s.property) })));
}

function allowedSortProperties(base: Catalog, view: View): Set<string> {
  const allowed = new Set<string>();
  const add = (p: unknown) => { if (typeof p === "string") allowed.add(property(p)); };
  if (Array.isArray(view.order)) view.order.forEach(add);
  sortOf(view).forEach(s => add(s.property));
  if (object(view.groupBy)) add(view.groupBy.property);
  if (object(base.properties)) Object.keys(base.properties).forEach(add);
  if (object(base.formulas)) Object.keys(base.formulas).forEach(p => add("formula." + p));
  // An orphan display-name entry must not revive a removed formula.
  for (const p of allowed) if (p.startsWith("formula.") &&
      (!object(base.formulas) || !Object.prototype.hasOwnProperty.call(base.formulas, p.slice(8)))) allowed.delete(p);
  return allowed;
}

export function projectCatalog(canonical: unknown, previous: unknown | null, local: unknown | null):
  { catalog: Catalog; droppedSorts: string[] } {
  const next = catalog(canonical);
  if (local === null) return { catalog: next, droppedSorts: [] };
  const current = catalog(local);
  // An interrupted save may leave the local copy already on the new structure.
  // Accept that case, but never overwrite unknown structural edits.
  let basis: Catalog;
  if (previous !== null && sameCatalogStructure(previous, current)) basis = catalog(previous);
  else if (sameCatalogStructure(canonical, current)) basis = catalog(canonical);
  else throw new Error("Local catalog has structural edits. No file was overwritten. Edit the canonical catalog for shared structure.");
  const droppedSorts: string[] = [];
  for (const view of next.views) {
    const old = basis.views.find(v => v.name === view.name && v.type === view.type);
    const localView = current.views.find(v => v.name === view.name && v.type === view.type);
    if (!old || !localView || sameSort(old, localView)) continue;
    const allowed = allowedSortProperties(next, view);
    if (!sameCatalogStructure(basis, canonical) && !sortOf(localView).every(s => allowed.has(property(s.property)))) {
      droppedSorts.push(view.name);
      continue;
    }
    // Preserve explicit removal of sorting as well as custom multi-column sorting.
    if (localView.sort === undefined) delete view.sort;
    else view.sort = clone(localView.sort);
  }
  return { catalog: next, droppedSorts };
}
