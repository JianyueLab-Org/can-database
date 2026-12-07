/**
 * 发布管理在浏览器里的那一半：草稿、计划请求体、差量预览，以及打给反代的四条路由。
 *
 * **这里不判任何关于数据的规则。** 哪个来源胜出、upsert 盖不盖得住导入值、withdraw 撤得掉
 * 什么，全由 can-db 的计划回答（`POST /aip/publications/plan`）。这里只做三件渲染层的事：
 * 把输入框的字符串变成 JSON 值，把草稿拼成请求体，把计划里的每一笔写入和编辑时读到的现行
 * 行对上，好让预览把「现行 / 本来源改前 / 改后」摆在一起。
 *
 * **为什么预览要现行行。** 计划的 `before` 是**同一个来源范围**截至生效期的那一版。一条导入
 * 行上第一次手工订正时，手工来源还没有这条，`before` 是 null —— 只看它，编辑会以为自己在
 * 新增一个实体。现行行（`GET /aip/tables/{table}/rows`）才是成员此刻看到的值。
 *
 * 浏览器安全：不 import `src/server` 下的任何东西。
 */
import {
  api,
  type ApiFailure,
  type ApiResult,
  type Plan,
  type PlanChange,
  type Row,
  type RowScope,
  type RowValue,
  type TableColumn,
  type VersionOp,
  type VersionRow,
  type VersionTable,
} from "@/lib/canDb";

/* --------------------------------------------------------------- 路由 */

/**
 * 一张顶层表在 `query`（`rowsQuery` 拼的）下胜出的行。`table` 来自 `GET /aip/tables`，反代
 * 白名单只放行 `[a-z_]{1,40}`。
 */
export function loadRows(
  table: string,
  query: string,
): Promise<ApiResult<VersionRow[]>> {
  return api<VersionRow[]>(`/api/v1/aip/tables/${table}/rows?${query}`);
}

export function planPublication(body: PlanBody): Promise<ApiResult<Plan>> {
  return api<Plan>("/api/v1/aip/publications/plan", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/**
 * 恢复计划的请求体。**必须点名表或来源范围**（`tables` / `scopes` 至少一样非空）：can-db 拒绝
 * 不点名的全库恢复（400）。
 */
export interface RestoreBody {
  targetAirac: string;
  /** 0 或省略 = 截至目标周期的最新状态。 */
  publicationId?: number;
  effectiveAirac: string;
  tables: string[];
  scopes: number[];
  reason: string;
}

export function planRestore(body: RestoreBody): Promise<ApiResult<Plan>> {
  return api<Plan>("/api/v1/aip/publications/restore/plan", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** 恢复点名了表或来源范围，可以发。 */
export function restoreScoped(
  body: Pick<RestoreBody, "tables" | "scopes">,
): boolean {
  return body.tables.length > 0 || body.scopes.length > 0;
}

/** 输入框里的来源范围 id（逗号或空白分隔），去重保序；有认不出的就是 null。 */
export function parseScopeIds(raw: string): number[] | null {
  const out: number[] = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    if (!/^[1-9][0-9]*$/.test(token)) return null;
    const id = Number(token);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 恢复表单里「截至哪次发布」：留空是 `undefined`（截至目标周期的最新状态），认不出是
 * `"invalid"`，超出 JavaScript 能精确表示的整数是 `"tooLarge"`（`Number` 会把
 * 9007199254740993 悄悄变成 …992，恢复到的就是另一次发布）。
 */
export function parsePublicationId(
  raw: string,
): number | undefined | "invalid" | "tooLarge" {
  const bound = raw.trim();
  if (!bound) return undefined;
  if (!/^[1-9][0-9]{0,18}$/.test(bound)) return "invalid";
  const id = Number(bound);
  return Number.isSafeInteger(id) ? id : "tooLarge";
}

/**
 * 发布已预览的计划。409 且 `error === "conflict"` 是「期间有人发布过」：计划原样保留，调用方
 * 要重新生成计划再预览一次，不能拿旧的 head 重试（见 `isHeadConflict`）。别的失败（如计划写入
 * 超过 HTTP 发布上限的 `too_large`）原样显示 can-db 的说明。
 */
export function publishPlans(
  planIds: string[],
  expectedHead: number,
): Promise<ApiResult<{ publicationId: number }>> {
  return api<{ publicationId: number }>("/api/v1/aip/publications/publish", {
    method: "POST",
    body: JSON.stringify({ planIds, expectedHead }),
  });
}

/** 发布上界冲突：只有 409 且 `error` 是 `conflict` 才是；别的 409 显示 can-db 的说明。 */
export function isHeadConflict(result: ApiFailure): boolean {
  return result.status === 409 && result.error === "conflict";
}

/* --------------------------------------------------------------- 手工范围 */

/**
 * 手工编辑落在哪个范围：层加访问类（档位、可否再分发）。can-db 的范围键就是访问类（如 `3n`），
 * 并拒绝比同一实体任一上游来源更宽的范围，所以编辑一条现行行时取它的层与**生效**访问类：
 * 手工行的上游比手工范围严时，订正改写进那个更严的手工范围（宽的那份读者本来就看不见）。
 */
export interface ManualTarget {
  layer: string;
  minAccess: number;
  redistributable: boolean;
}

export function rowTarget(
  row: VersionRow,
  op: VersionOp = "upsert",
): ManualTarget {
  const s = row.sourceScope;
  // 撤销只撤得掉那一行自己所在的手工范围里的那条。
  if (op === "withdraw") {
    return {
      layer: s.layer,
      minAccess: s.minAccess,
      redistributable: s.redistributable,
    };
  }
  return {
    layer: s.layer,
    minAccess: s.effectiveMinAccess,
    redistributable: s.effectiveRedistributable,
  };
}

/** 这一行按读取规则生效的访问类比它所在范围自己的严（上游来源约束了手工行）。 */
export function stricterThanScope(scope: RowScope): boolean {
  return (
    scope.effectiveMinAccess > scope.minAccess ||
    (scope.redistributable && !scope.effectiveRedistributable)
  );
}

/** 访问类的范围键写法：档位加 `r`（可再分发）或 `n`。 */
export function accessClass(
  minAccess: number,
  redistributable: boolean,
): string {
  return `${minAccess}${redistributable ? "r" : "n"}`;
}

export function sameTarget(a: ManualTarget, b: ManualTarget): boolean {
  return (
    a.layer === b.layer &&
    a.minAccess === b.minAccess &&
    a.redistributable === b.redistributable
  );
}

/* --------------------------------------------------------------- 值 */

/**
 * 键序无关的 JSON。计划里的 `key` 是 can-db 按列名排好的，编辑时读到的行是按登记表的列序
 * 排的 —— 同一个实体的两份键要比得上。`undefined` 当 null：快照里缺的列读出来就是 NULL。
 */
export function canonical(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 草稿里一个实体的身份：表名加键。 */
export function draftId(table: string, key: Row): string {
  return `${table}:${canonical(key)}`;
}

export function topLevelTables(tables: VersionTable[]): VersionTable[] {
  return tables.filter((t) => !t.parent);
}

export function childTablesOf(
  tables: VersionTable[],
  parent: string,
): VersionTable[] {
  return tables.filter((t) => t.parent === parent);
}

/** 顶层表一行的全部列：实体键在前，资料列在后。 */
export function rowColumns(spec: VersionTable): TableColumn[] {
  return [...(spec.entity ?? []), ...spec.data];
}

/** 子表一条记录的全部列：键在前（程序点的 `variant_seq` 也在里面），资料列在后。 */
export function childColumns(spec: VersionTable): TableColumn[] {
  return [...(spec.key ?? []), ...spec.data];
}

/** 一行的实体键。缺的键列是 null —— can-db 会说它缺了什么。 */
export function entityKey(spec: VersionTable, values: Row): Row {
  return Object.fromEntries(
    (spec.entity ?? []).map((c) => [c.name, values[c.name] ?? null]),
  );
}

/** 一个值在输入框里的样子。布尔用 "true"/"false"，空值用空串。 */
export function toInput(col: TableColumn, value: RowValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.join(", ");
  if (col.type === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * 表单一行的输入框值变成草稿里的值。没动过的格交回载入时的原值；
 * 留空且有默认值、又不是原样未动的列不交：省略才取默认值，交一个 null 是 NULL。
 */
export function collectRow(
  cols: TableColumn[],
  cells: Record<string, string>,
  loaded: Row | null = null,
): Row {
  const out: Row = {};
  for (const col of cols) {
    const raw = cells[col.name] ?? "";
    const was = loaded?.[col.name];
    const untouched = was !== undefined && toInput(col, was) === raw;
    if (raw.trim() === "" && col.hasDefault && !untouched) continue;
    out[col.name] = untouched ? was : fromInput(col, raw);
  }
  return out;
}

/** 子表的一条记录：输入框值，加载入时的原值（新加的记录是 null）。原值跟着记录走，不按下标对。 */
export interface ChildRecord {
  cells: Record<string, string>;
  loaded: Row | null;
}

/** 读到的子记录变成表单记录，每条带着自己的原值。 */
export function loadChildRecords(
  cols: TableColumn[],
  rows: Row[],
): ChildRecord[] {
  return rows.map((row) => ({
    cells: Object.fromEntries(
      cols.map((c) => [c.name, toInput(c, row[c.name])]),
    ),
    loaded: row,
  }));
}

/** 新加的一条空记录。 */
export function newChildRecord(cols: TableColumn[]): ChildRecord {
  return {
    cells: Object.fromEntries(cols.map((c) => [c.name, ""])),
    loaded: null,
  };
}

/** 输入框里认不出的数字。`column` 让表单把错标在那一列旁边。 */
export class InputError extends Error {
  constructor(public column: string) {
    super(column);
  }
}

/** 输入框里的字符串变成 JSON 值。空串是 null（非空文本列是空字符串）。 */
export function fromInput(col: TableColumn, raw: string): RowValue {
  const text = raw.trim();
  if (col.type === "text" || col.type === "enum") {
    if (text === "") return col.nullable ? null : "";
    return col.type === "text" ? raw : text;
  }
  if (text === "") return null;
  if (col.type === "boolean") return text === "true";
  if (col.type === "double[]") {
    const nums = text
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) throw new InputError(col.name);
    return nums;
  }
  const n = Number(text);
  if (!Number.isFinite(n)) throw new InputError(col.name);
  if (col.type !== "double" && !Number.isInteger(n))
    throw new InputError(col.name);
  return n;
}

/**
 * 行列表的查询串：周期、填了的实体键列、分页。can-db 只认实体键列做筛选（按文本形式比较），
 * 别的列在这里就丢掉，免得换来一个 400。
 */
export function rowsQuery(
  spec: VersionTable,
  filter: Record<string, string>,
  airac: string,
  limit: number,
  offset: number,
): string {
  const params = new URLSearchParams({ airac });
  for (const c of spec.entity ?? []) {
    const v = (filter[c.name] ?? "").trim();
    if (v) params.set(c.name, v);
  }
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  return params.toString();
}

/**
 * 一个实体现在由谁服务（新增、按键操作、409 后重读草稿时用）。键里的 NULL 不能当筛选（can-db
 * 按文本比较），所以只按非 NULL 的键列筛，逐页取到整个键对上、或者取完为止 —— 只看第一页，排
 * 在后面的那条会被当成不存在。读失败原样返回，**不当作「没有这个实体」**：那样预览会把一条导入
 * 行当成新增。
 */
export async function findResolved(
  spec: VersionTable,
  key: Row,
  airac: string,
  load: typeof loadRows = loadRows,
  page = 50,
): Promise<{ ok: true; row: VersionRow | null } | ApiFailure> {
  const strings = Object.fromEntries(
    Object.entries(key).map(([k, v]) => [k, v === null ? "" : String(v)]),
  );
  const want = canonical(key);
  for (let offset = 0; ; offset += page) {
    const result = await load(
      spec.name,
      rowsQuery(spec, strings, airac, page, offset),
    );
    if (!result.ok) return result;
    const rows = result.data ?? [];
    const row = rows.find((r) => canonical(entityKey(spec, r.values)) === want);
    if (row) return { ok: true, row };
    if (rows.length < page) return { ok: true, row: null };
  }
}

/* --------------------------------------------------------------- 草稿 */

/**
 * 草稿里的一笔：一个实体要怎么变。upsert 带整行（`values`）和组表的全部子记录；另外三种只
 * 带键。`resolved` 是编辑时读到的现行行，新实体为 null —— 只给预览用，不进请求体。
 */
export interface DraftEntry {
  table: string;
  op: VersionOp;
  key: Row;
  values: Row | null;
  children: Record<string, Row[]> | null;
  resolved: VersionRow | null;
}

/** 放进草稿：同一个实体已经在里面时原地替换（一个实体在一份计划里只能出现一次）。 */
export function putEntry(draft: DraftEntry[], entry: DraftEntry): DraftEntry[] {
  const id = draftId(entry.table, entry.key);
  const at = draft.findIndex((e) => draftId(e.table, e.key) === id);
  if (at < 0) return [...draft, entry];
  return draft.map((e, i) => (i === at ? entry : e));
}

/**
 * 草稿的修订号：草稿每改一次 `bump()`。异步请求开始时记下 `stamp()`，回来时 `current(stamp)`
 * 不成立就丢掉结果 —— 等待期间草稿变了，旧请求的计划不能和新草稿拼在一起预览、发布。
 */
export function draftRevision() {
  let n = 0;
  return {
    bump() {
      n += 1;
    },
    stamp(): number {
      return n;
    },
    current(stamp: number): boolean {
      return stamp === n;
    },
  };
}

/**
 * 发布成功后从草稿里拿掉已发布的那几笔（按对象身份比，不按实体）：计划生成之后才放进来、或原地
 * 替换过的一笔没有被发布，要留下。
 */
export function withoutPublished(
  draft: DraftEntry[],
  published: DraftEntry[],
): DraftEntry[] {
  const done = new Set(published);
  return draft.filter((e) => !done.has(e));
}

export interface PlanRow {
  table: string;
  op: VersionOp;
  values: Row;
  children?: Record<string, Row[]>;
}

export function planRows(
  entries: DraftEntry[],
  tables: VersionTable[],
): PlanRow[] {
  const groups = new Set(tables.filter((t) => t.group).map((t) => t.name));
  return entries.map((e) => {
    if (e.op !== "upsert") return { table: e.table, op: e.op, values: e.key };
    const row: PlanRow = {
      table: e.table,
      op: "upsert",
      values: e.values ?? e.key,
    };
    if (groups.has(e.table)) row.children = e.children ?? {};
    return row;
  });
}

/** 计划请求体：手工范围的层与访问类决定范围键，新范围按这个访问类、手工优先级写状态。 */
export interface PlanBody {
  effectiveAirac: string;
  layer: string;
  minAccess: number;
  redistributable: boolean;
  reason: string;
  rows: PlanRow[];
}

export function planBody(input: {
  effectiveAirac: string;
  target: ManualTarget;
  reason: string;
  entries: DraftEntry[];
  tables: VersionTable[];
}): PlanBody {
  return {
    effectiveAirac: input.effectiveAirac,
    layer: input.target.layer,
    minAccess: input.target.minAccess,
    redistributable: input.target.redistributable,
    reason: input.reason.trim(),
    rows: planRows(input.entries, input.tables),
  };
}

/* --------------------------------------------------------------- 预览 */

export interface ColumnDiff {
  name: string;
  /** 现行行里的值；没有现行行时 undefined。 */
  current: unknown;
  /** 本来源改前；`before` 为 null 时 undefined。 */
  before: unknown;
  after: unknown;
  /** 改后和比较基准（有现行行时是现行行，否则是本来源改前）不同。新实体每一列都算。 */
  changed: boolean;
}

export interface ChildDiff {
  table: string;
  current: number | null;
  before: number | null;
  after: number;
  changed: boolean;
}

export interface PreviewItem {
  change: PlanChange;
  resolved: VersionRow | null;
  /** 既没有现行行、本来源也没有上一版：真正的新实体。 */
  isNew: boolean;
  columns: ColumnDiff[];
  children: ChildDiff[];
}

/** 版本快照里的簿记字段，不是列。 */
const NOT_COLUMNS = new Set(["op", "children"]);

type Snapshot = Record<string, unknown>;

function childrenOf(snapshot: Snapshot | null | undefined, table: string) {
  const kids = snapshot?.children as Record<string, unknown[]> | undefined;
  return kids?.[table];
}

/** 子记录投到子表自己的列上再比：快照里的父链接、id 这类东西不算改动。 */
function projected(records: unknown[] | undefined, names: string[]): string {
  return canonical(
    (records ?? []).map((r) =>
      Object.fromEntries(names.map((n) => [n, (r as Snapshot)[n] ?? null])),
    ),
  );
}

/**
 * 把计划里的每一笔写入和草稿对上（按表名加键，键序无关），算出列级和子表级的差量。恢复计划
 * 没有草稿，`resolved` 都是 null。tombstone（withdraw / suppress / unsuppress）不列列差量：
 * 它们只带键，列出来的全是默认值。
 */
export function previewItems(
  changes: PlanChange[],
  entries: DraftEntry[],
  tables: VersionTable[],
): PreviewItem[] {
  const byId = new Map(entries.map((e) => [draftId(e.table, e.key), e]));
  const byName = new Map(tables.map((t) => [t.name, t]));
  return changes.map((change) => {
    const resolved =
      byId.get(draftId(change.table, change.key))?.resolved ?? null;
    const isNew = resolved === null && change.before === null;
    if (change.op !== "upsert") {
      return { change, resolved, isNew, columns: [], children: [] };
    }
    const current: Snapshot | undefined = resolved?.values;
    const before = change.before ?? undefined;
    const after = change.after ?? {};
    const base = current ?? before ?? {};

    const spec = byName.get(change.table);
    const order = spec ? rowColumns(spec).map((c) => c.name) : [];
    const extra = [
      ...new Set([
        ...Object.keys(current ?? {}),
        ...Object.keys(before ?? {}),
        ...Object.keys(after),
      ]),
    ]
      .filter((n) => !NOT_COLUMNS.has(n) && !order.includes(n))
      .sort();
    const columns = [...order, ...extra].map((name) => ({
      name,
      current: current?.[name],
      before: before?.[name],
      after: after[name],
      changed: isNew || canonical(after[name]) !== canonical(base[name]),
    }));

    const children = spec
      ? childTablesOf(tables, spec.name).flatMap((child) => {
          const names = childColumns(child).map((c) => c.name);
          const now = resolved?.children?.[child.name];
          const was = childrenOf(before, child.name);
          const next = childrenOf(after, child.name);
          if (!now && !was && !next) return [];
          const reference = resolved ? now : was;
          return [
            {
              table: child.name,
              current: resolved ? (now?.length ?? 0) : null,
              before: was ? was.length : null,
              after: next?.length ?? 0,
              changed:
                isNew || projected(next, names) !== projected(reference, names),
            },
          ];
        })
      : [];

    return { change, resolved, isNew, columns, children };
  });
}
