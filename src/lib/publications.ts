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
  type ApiResult,
  type Plan,
  type PlanChange,
  type Row,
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

export interface RestoreBody {
  targetAirac: string;
  /** 0 或省略 = 截至目标周期的最新状态。 */
  publicationId?: number;
  effectiveAirac: string;
  reason: string;
}

export function planRestore(body: RestoreBody): Promise<ApiResult<Plan>> {
  return api<Plan>("/api/v1/aip/publications/restore/plan", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/**
 * 发布已预览的计划。409 是「期间有人发布过」（或计划的 head 落后了）：计划原样保留，调用方
 * 要重新生成计划再预览一次，不能拿旧的 head 重试。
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

/** 首次手工发布时的来源策略。优先级不给：can-db 补手工来源的默认值。 */
export interface DraftPolicy {
  minAccess: number;
  redistributable: boolean;
}

export interface PlanBody {
  effectiveAirac: string;
  layer: string;
  reason: string;
  policy?: DraftPolicy;
  rows: PlanRow[];
}

export function planBody(input: {
  effectiveAirac: string;
  layer: string;
  reason: string;
  policy: DraftPolicy | null;
  entries: DraftEntry[];
  tables: VersionTable[];
}): PlanBody {
  return {
    effectiveAirac: input.effectiveAirac,
    layer: input.layer,
    reason: input.reason.trim(),
    ...(input.policy ? { policy: input.policy } : {}),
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
