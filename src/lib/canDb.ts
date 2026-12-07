/**
 * 岛屿怎么跟 can-db 说话。
 *
 * 浏览器安全：没有密钥，不 import `src/server` 下的任何东西。
 *
 * 打的是**同源**的 `/api/v1/aip/...`，由本站的反代转进集群
 * （`src/pages/api/v1/[...path].ts`）。can-db 在集群外没有地址，所以这不是「顺手
 * 避开 CORS」，这是唯一的通路。
 *
 * 导出的形状和 can-web / can-portal 的 `canApi.ts` 一致，因为 can-db 的响应用的
 * 是同一个 `{status, data, timestamp}` 信封 —— 抄同一份读法比发明第二种省事，也
 * 省得下一个人去猜哪个站用哪种。
 */

/**
 * 这批数据能拿它做什么。
 *
 * can-db 算的，不是这一页算的 —— 它描述的是**这次读取里调用方能看见的那些来源**。
 * 导出文件的抬头就印它。
 *
 * **`notice` 在可以再分发的时候是空字符串。** 不要在那种情况下自己补一句「本文件
 * 可自由使用」：一份导出文件绝不该带一句鼓励人把它传出去的话。
 *
 * 字段名和 Go 那边 `aip.Licence` 的 json 标签逐字对应 —— 改一边要改两边。
 */
export interface Licence {
  redistributable: boolean;
  restricted: boolean;
  airac: string[];
  notice: string;
  attributions: string[];
}

export interface ApiFailure {
  ok: false;
  status: number;
  error: string;
  message: string;
  /** 写路由违反约束时（`error: "constraint"`）can-db 给的约束名。 */
  constraint?: string;
  /** 同上，违反约束的列；数据库没给时为空串。 */
  column?: string;
}
export type ApiResult<T> =
  | {
      ok: true;
      data: T;
      licence: Licence | null;
      /** 响应头 `X-Next-Cursor`：还有下一页时的游标（今天只有 `/aip/airports` 给）。 */
      nextCursor: string | null;
    }
  | ApiFailure;

/**
 * 调 can-db。
 *
 * 失败**不抛异常**：绝大多数失败是「没权限」或者「这个机场没数据」，那句话该出现
 * 在页面上而不是一个 500；真正的网络故障是 status 0，调用方分得出来。
 */
export async function api<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: "network",
      message: "网络连接失败，请稍后再试。",
    };
  }

  const body = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: String(body.error ?? "http_error"),
      message: String(body.message ?? `请求失败（${response.status}）`),
      ...(typeof body.constraint === "string"
        ? { constraint: body.constraint }
        : {}),
      ...(typeof body.column === "string" ? { column: body.column } : {}),
    };
  }

  const data = "data" in body ? body.data : body;
  const licence = (body.licence as Licence | undefined) ?? null;
  return {
    ok: true,
    data: data as T,
    licence,
    nextCursor: response.headers.get("x-next-cursor"),
  };
}

/* ---------------------------------------------------------------------------
   can-db 的返回形状。手写而不是从 Go 生成：两个仓库各自发布，一个生成步骤会把它
   们的发布节奏绑在一起，而这几个结构一年也未必动一次。字段名和 Go 那边的 json
   标签逐字对应 —— 改一边要改两边。
--------------------------------------------------------------------------- */

/**
 * 总览里的一个来源（can-db 的 `source_scope`）：至少在一个机场上胜出的那些。
 *
 * 字段名沿用旧的数据集那一行，但意思跟着时态模型变了（can-db 的 `internal/aip` 的
 * `Overview`）：`id` 是 `source_scope.id`，`airac` 是它胜出的机场里最新的生效期，`state`
 * 永远是 `"active"`，`activatedAt` 是它胜出的最新一版机场的发布时间，`minAccess` /
 * `redistributable` 取历史和现行里更严的那个。
 */
export interface SourceSummary {
  id: number;
  /** 控制台手工发布的来源（can-db 的 `origin = manual`）。 */
  manual?: boolean;
  airac: string;
  state: string;
  redistributable: boolean;
  createdAt: string;
  activatedAt: string | null;
  airports: number;
  /**
   * 看这个来源要多少级 aipAccess。**1 = 公开，3 = 受限（官方汇编）。**
   *
   * **控制台要把它显示出来。** 一个校对数据的人应该分得清手上这条是官方汇编还是面向模拟
   * 的派生物 —— 两者的权威性和可再分发性都不一样，而它们在页面上长得一模一样。
   */
  minAccess: number;
}

/** AIRAC 一期：周期号和生效日（UTC 日期，`YYYY-MM-DD`）。 */
export interface AiracCycle {
  ident: string;
  effective: string;
}

/** `GET /aip/airac`：今天生效的一期和下一期。can-db 按日历算，不读库。 */
export interface AiracCalendar {
  current: AiracCycle;
  next: AiracCycle;
}

/* ---------------------------------------------------------------------------
   5 级发布管理的形状。字段名和 can-db `internal/aip` 的 `Column`、`VersionTableInfo`、
   `VersionRow`、`ScopeRef`、`PlanChange`、`Publication`、`PublicationChange` 以及
   `internal/httpx/publications.go` 的 `planResponse` 逐字对应。
--------------------------------------------------------------------------- */

export type ColumnType =
  | "text"
  | "integer"
  | "smallint"
  | "bigint"
  | "double"
  | "boolean"
  | "double[]"
  | "enum";

export interface TableColumn {
  name: string;
  type: ColumnType;
  enumType?: string;
  /** 枚举或带 CHECK (… IN …) 的文本列可取的值。 */
  values?: string[];
  nullable: boolean;
  /** upsert 时可以省略（省略就是列默认值）。 */
  hasDefault: boolean;
  /** 自动生成，不可写。 */
  identity: boolean;
}

/**
 * `GET /aip/tables` 的一项：一张版本表。顶层表有 `entity`（一个实体按它解析）和 `data`；
 * 子表有 `parent`、`key`（父链接之后的键列）和 `data`，记录随父表的 upsert 走
 * `children[<子表名>]`。`group` 标出 upsert 带子记录的顶层表。父表永远排在子表前面。
 */
export interface VersionTable {
  name: string;
  parent?: string;
  entity?: TableColumn[];
  key?: TableColumn[];
  data: TableColumn[];
  group?: boolean;
}

export type RowValue = string | number | boolean | number[] | null;
export type Row = Record<string, RowValue>;

/** 一个来源范围。没有上游名字（`origin`），只说是不是控制台自己的（`manual`）。 */
export interface ScopeRef {
  id: number;
  layer: string;
  scopeKey: string;
  manual: boolean;
}

/**
 * 行所在范围连同它在这次读取里的访问类：档位取历史与现行中较严的，可再分发要两者都允许。
 * `effective*` 是这一行按 can-db 读取规则生效的访问类：手工 upsert 取它自己与同一实体每个
 * 上游来源的较严者，别的行与范围相同。订正这一行要发布在同层、生效访问类的手工范围里 ——
 * can-db 拒绝更宽的。
 */
export interface RowScope extends ScopeRef {
  minAccess: number;
  redistributable: boolean;
  effectiveMinAccess: number;
  effectiveRedistributable: boolean;
}

/**
 * `GET /aip/tables/{table}/rows` 的一行：在这次读取里胜出的实体。`values` 带齐每一个实体
 * 键列和资料列（NULL 也在），组表另带全部子记录 —— 改完原样交回计划就是一条整行 upsert。
 */
export interface VersionRow {
  sourceScope: RowScope;
  effectiveAirac: string;
  publicationId: number;
  values: Row;
  children?: Record<string, Row[]>;
}

export type VersionOp = "upsert" | "withdraw" | "suppress" | "unsuppress";

/**
 * 计划里的一笔写入。**`before` 是同一个来源范围截至生效期的那一版**，不是跨来源解析后的
 * 现行值：在一条导入行上第一次手工订正，`before` 是 null —— 那不是「新实体」，所以预览
 * 要把现行行摆在旁边（`lib/publications.ts` 的 `previewItems`）。数据计划带 `scopeKey`，
 * 恢复计划带 `scopeId`。
 */
export interface PlanChange {
  table: string;
  scopeId?: number;
  scopeKey?: string;
  op: VersionOp;
  key: Row;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** `POST /aip/publications/plan` 和 `…/restore/plan` 的回答：存好的计划和它的差量。 */
export interface Plan {
  id: string;
  /** 发布时原样交回的 `expectedHead`。 */
  head: number;
  upserts: number;
  withdraws: number;
  suppresses: number;
  unchanged: number;
  /** 由这份计划的策略写下第一份状态的范围。 */
  newScopes: string[];
  /** 最多 500 笔；计数永远是全的。 */
  changes: PlanChange[];
  truncated: boolean;
}

export type PublicationKind =
  "baseline" | "import" | "correction" | "withdrawal" | "restore" | "policy";

export interface Publication {
  id: number;
  publishedAt: string;
  actor: string;
  kind: PublicationKind | string;
  /** 恢复发布恢复到的那次发布号（截至的上界）；别的种类为 null。 */
  restores: number | null;
  note: string;
}

export interface PublicationPage {
  publications: Publication[];
  /** 下一页的 `before` 游标；最后一页为 null。 */
  next: number | null;
}

export interface PublicationChange {
  id: number;
  sourceScope: ScopeRef;
  table: string;
  key: Row;
  effectiveAirac: string;
  op: VersionOp;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface PublicationDetail {
  publication: Publication;
  changes: PublicationChange[];
  /** 下一页的 `after` 游标；最后一页为 null。 */
  next: number | null;
}

/** 受限数据的门槛，即 3 级「受限可调用」（`ACCESS_RESTRICTED_CALL`）。4、5 级也满足。 */
export const RESTRICTED_ACCESS = 3;

/** 这批数据是不是受限的。 */
export function isRestricted(minAccess: number | undefined): boolean {
  return (minAccess ?? 0) >= RESTRICTED_ACCESS;
}

/**
 * 总览 —— can-db 现在在服务什么。
 *
 * **这些数字是 can-db 算的，不是这一页算的。** 「什么叫在服务」是一条关于这批数据的规则，
 * 归 can-db（`internal/aip` 的 `Overview`）。
 *
 * `datasets` 沿用旧名，现在是**这次读取看得见的来源范围数**；`active` 是其中至少胜出一个
 * 机场的来源，最新周期在前。只带机位或航图的来源计入 `datasets`、不在 `active` 里，所以
 * 两个数可以不一样。
 */
export interface Overview {
  datasets: number;
  active: SourceSummary[];
  liveAirac: string | null;
  airports: number;
}

export interface Airport {
  icao: string;
  fir: string | null;
  name: string | null;
  lat: number;
  lon: number;
  elev: number | null;
  variation: number | null;
  airac: string;
}

/**
 * 机场索引的一行：一个机场加上它的机位数。
 *
 * **和 AirportDetail 分开是必须的**，不是整理癖：详情里 `stands` 是一个数组，这里是
 * 一个计数，两者用同一个 JSON 名字。Go 那边把它们放进同一个结构体时，编码器会静默地
 * 挑浅的那一个，于是详情页的机位列表变成一个数字 —— 那个 bug 就是这么来的。
 */
export interface AirportSummary extends Airport {
  stands: number;
}

/** 跑道的**物理**数据 —— 没有坐标，那份汇编不给。几何在 `Runway` 里，两者按代号拼。 */
export interface RunwayDetail {
  ident: string;
  pair: string | null;
  /** 米，全部。 */
  lengthM: number | null;
  widthM: number | null;
  stripLengthM: number | null;
  stripWidthM: number | null;
  surface: string | null;
  strength: string | null;
  strengthDesc: string | null;
  trueBrg: number | null;
  slope: string | null;
  elevM: number | null;
  thrElevM: number | null;
  thrDisplaceM: number | null;
  stopwayM: number | null;
  clearwayM: number | null;
  takeoffM: number | null;
  landingM: number | null;
  asdaM: number | null;
  note: string | null;
}

export interface Runway {
  id: string;
  opposite: string | null;
  hdg: number | null;
  lat: number;
  lon: number;
  endLat: number;
  endLon: number;
}

export interface Stand {
  name: string;
  lat: number;
  lon: number;
  hdg: number | null;
  span: number | null;
}

/**
 * 程序上的一个航路点。
 *
 * **lat/lon 可以是 null，而且这不是边角情况**：2608 里 41144 个程序点有 311 个引用了
 * 任何来源都不认识的代号。代号本身仍然属于那条飞行计划航路，所以它被保留、坐标留空 ——
 * 画图的一方要自己跳过这些点，而不是指望它们不存在。
 */
export interface ProcedurePoint {
  /** 空串表示这条腿**没有定位点** —— CA/VI 这类终止在高度或航向上的腿。 */
  ident: string;
  lat: number | null;
  lon: number | null;

  /** 下面这些只有 AIP 编码图那一份给得出，别的来源是 null。 */
  path: string | null;
  transition: string | null;
  routeType: string | null;
  /** ARINC 424 的编码字符串原样（`05910B03940A`），**没有解码**。 */
  alt: string | null;
  speedKt: number | null;
  speedKind: string | null;
  turn: string | null;
  courseMag: number | null;
  vpaDeg: number | null;
  flyover: boolean | null;
  isMap: boolean | null;
  /** 进近的三段：final / missed / transition。SID/STAR 是 null。 */
  part: string | null;
}

export interface Procedure {
  kind: "sid" | "star" | "approach";
  name: string;
  runway: string | null;
  /** 这条程序服务的全部跑道，逗号分隔 —— 一条 SID 常常服务好几条。 */
  runways: string | null;
  chart: string | null;
  variant: string | null;
  /** 有序代号，印出来的程序清单读的是这一串。 */
  points: string[];
  /** 同一串，带坐标。`path[i].ident === points[i]`，长度也一定相同。 */
  path: ProcedurePoint[];
}

/** 一条航路整体的属性 —— 航段表只有一段段的连接，没有这一层。 */
export interface AirwayMeta {
  /**
   * 汇编给的类型（'国内对外开放航路' 之类）。要按类型分色就用它，**别按 designator 的
   * 字母猜** —— 猜出来的分色在图上一样好看，错了没人会发现。
   */
  locType: string | null;
  lengthKm: number | null;
  lengthNm: number | null;
  /** **米**，整条航路的最低超障高度。 */
  mtcaM: number | null;
  note: string | null;
}

/**
 * 航路网的一段。
 *
 * **这是一个对象，不是三元组。** 这里从前写的是 `[string, string, string]`，而 can-db
 * 一直给的是这六个字段 —— 见下面 `AirwayGraph` 上那段。
 */
export interface AirwaySegment {
  airway: string;
  /**
   * **图键，不是代号。** Navigraph 的行是 `ident@region/kind`（`AKAGI@RJ/waypoint`），
   * 没对上的 NAIP 点是光秃秃的代号。它是 `AirwayGraph.fixes` 的键，也是这一段的身份：
   * 两个同名的点是两个键。显示用 `fromIdent`/`toIdent`（`lib/viewport.ts` 的
   * `segmentIdents`）。
   */
  from: string;
  to: string;
  /** 显示用的代号。老 can-db 不给，那时 `from`/`to` 本身就是代号。 */
  fromIdent?: string;
  toIdent?: string;
  /**
   * `both` | `forward`（只能 from→to）| `backward`（只能 to→from）。
   *
   * **方向不是装饰。** 少了它这张图就是无向的，规划器会逆着单向航路排出一条图上好看、
   * 报不上去的航路。不过规划在 can-db（`internal/aip/route.go`），这个站只画，而一条单
   * 向航路和一条双向的在图上是同一条线 —— 所以这个字段今天**没有用到**。
   */
  dir: "both" | "forward" | "backward";
  /** 英尺。来源没发布高度带时是 null（Go 那边是 `*int`，nil 序列化成 `null`）。 */
  minAlt: number | null;
  maxAlt: number | null;
}

/**
 * 全国航路网。
 *
 * `fixes` 是 ident → [lat, lon]，`segments` 是一段段的连接。一次取整张图而不是按 FIR
 * 切：一条 ZGGG→ZBAA 的航路跨四个 FIR，在边界上切开的图只能规划到那一块的边缘。
 *
 * **`segments` 从前在这里被写成 `Array<[string, string, string]>`，而它一直是对象。**
 * 那不是一处笔误可以带过的事：`NetworkMap.vue` 照着这份声明对每一段做数组解构，而对着
 * 一个普通对象解构会抛 `TypeError: … is not iterable` —— 航路图层一条线都画不出来，而
 * 且因为那一下同样发生在 `moveend`/`zoomend` 的处理里，之后每一次平移缩放都把航路名和
 * 航路点名字一起带走。CI 全绿，因为**漂移的正是手写的这一半**：`vue-tsc` 拿着错的声明
 * 去校验用它的代码，两边自洽。
 *
 * 所以这一段的教训不是「小心一点」，是文件抬头那句话要当真：**字段名和 Go 的 json 标
 * 签逐字对应，改一边要改两边**（can-db 的 `internal/aip/store.go`，`AirwayGraph` /
 * `AirwaySegment` / `AirwayMeta` 三个结构）。
 */
export interface AirwayGraph {
  /** 图键 → [lat, lon]。带 `bbox` 时只含和盒子相交的航段（任何高度层）的端点。 */
  fixes: Record<string, [number, number]>;
  /**
   * designator → 这条航路整体的属性。**这个站今天一个字段都没读**，写在这里是因为接口
   * 确实给 —— 一份「只写用得到的字段」的手写类型正是上面那个 bug 的来路。
   */
  airways: Record<string, AirwayMeta>;
  segments: AirwaySegment[];
}

export interface AirportDetail extends Airport {
  /** 汇编才有的属性，别的来源给不了就是 null。 */
  iata: string | null;
  /** 米 —— 中国管制按米发布，这两个不换算成英尺。 */
  transitionAltM: number | null;
  transitionLevelM: number | null;
  bureau: string | null;
  isInternational: boolean | null;
  milOps: string | null;
  longestRwyM: number | null;
  note: string | null;
  speedLimitKt: number | null;
  speedLimitBelowFt: number | null;

  runways: Runway[];
  runwayDetails: RunwayDetail[];
  stands: Stand[];
  procedures: Procedure[];
}

/**
 * 一个机场的一张航图（can-db 的 `internal/aip/chart.go`，`Chart`）。
 *
 * `id` 是 can-db 的 `chart_file_version.id`：单张图在版本表里的身份，取图走
 * `/api/v1/aip/charts/{id}/file`（`lib/charts.ts`）。不是旧的 dataset `chart.id`。
 */
export interface Chart {
  id: number;
  category: "STAR" | "APP" | "TAXI" | "SID" | "REF";
  name: string;
  /** 机场细则没有图号。 */
  page: string | null;
  kind: string;
  isSup: boolean;
  bytes: number;
}

/** `GET /api/v1/aip/airports/{icao}/charts`：按机场解析胜出的那一组。 */
export interface AirportCharts {
  icao: string;
  /** 胜出那一组的生效期；一张都看不见时是 null。 */
  airac: string | null;
  charts: Chart[];
}

/**
 * **我们实际开的**一个席位，来自扇区包的 `[POSITIONS]`。
 *
 * 全网只有这一份了。汇编 `CONTROLLED` 切出来的那 594 个（从前的 `Unit` / `Position` /
 * `PositionFrequency`）**已经删掉**：can-db 的 `/api/v1/aip/positions` 换成了这一份，
 * 那三个类型再没有东西能填满它们，而一个填不满的类型会让下一个人照着它写一个永远空的页。
 *
 * 数据本身没删 —— `airspace` 上的 `unit`/`unit_kind`/`sector_code` 三列还在 can-db 的库
 * 里，只是没人读。要它回来是 can-db 那边的一次决定，不是这里补一个 interface。
 */
export interface NetworkPosition {
  callsign: string;
  radioName: string | null;
  freqMhz: number | null;
  /** 扇区归属表引用的标识。呼号**不唯一** —— 一个区调呼号常带十几条，各管一个扇区。 */
  identifier: string | null;
  middleLetter: string | null;
  prefix: string | null;
  /** DEL/GND/TWR/APP/DEP/CTR/FSS/ATIS/GCA/RMP */
  facility: string;
  squawkStart: string | null;
  squawkEnd: string | null;
  /** 归属包 —— 这个席位由哪个包定义为准。频率、标识都以它为准。 */
  package: string;
  /**
   * **除归属包之外**还定义过这个席位的包，逗号分隔；**对账用，不是权威**。888 行里只有
   * 104 行非空 —— 空是常态，意思是「只有归属包定义了它」，不是「不知道」。
   *
   * 从前这一列叫 `packages`，装的是**全部**包（含归属包）。换成归属包规则之后语义反了，
   * 所以名字也换了 —— 一个照旧读 `packages` 的地方会拿到 undefined 而不是错误。
   */
  alsoIn: string | null;
  visibilityPoints: number;
}

/** top-down 链上的一环。`rank` 0 是优先级最高的那个。 */
export interface SectorOwner {
  rank: number;
  identifier: string;
  /**
   * **可能是 null。** 那表示这个标识在它那个包里找不到对应席位（全库 46 处，6 个标识）。
   * 行留着是因为删了 `rank` 会出现空洞，而 rank 就是 top-down 的全部意义 —— 所以画的
   * 一方要把它显示成「这一环解析不到」，不是跳过。
   */
  callsign: string | null;
}

/**
 * **我们实际划的**一个管制扇区，来自扇区包的 `[AIRSPACE]`。
 *
 * 和汇编那 594 个（`airspace` 上 `family='controlled'`）不是一回事：那边是官方怎么划的、
 * 跟 NAIP 那期的 3 级门槛走；这边是我们自己划的，不设门槛。
 *
 * **形状有两种，不要假定是多边形。** `shape === "circle"` 时 `vertices` 是空的，圆心和
 * 半径才是它的几何 —— 569 块里有 140 块是圆。圆**不离散化**，因为离散化会把弧拉成弦；
 * 画的一方用 `L.circle`（半径是海里，乘 1852 换成米）。把圆当成「顶点还没导进来」，屏
 * 幕上就会缺一块空域而没有任何报错。
 */
export interface NetworkSector {
  id: number;
  package: string;
  name: string;
  seq: number;
  /** **英尺。** ESE 就是英尺，字段名带着单位。 */
  floorFt: number;
  ceilingFt: number;
  /** TWR / APP / CTR / GND / FSS —— 但取值域比这五个大，别照着写穷举。 */
  facility: string;
  shape: "polygon" | "circle";
  centreLat: number | null;
  centreLon: number | null;
  radiusNm: number | null;
  /** 拼好的闭环，`[lat, lon]`；`shape === "circle"` 时是空的。 */
  vertices: [number, number][];
  /** 按 rank 排好的 top-down 链。 */
  owners: SectorOwner[];
  depAirports: string[];
  arrAirports: string[];
  activeRunways: string[];
  alsoIn: string | null;
}

/** 一个扇区在某一份在线名单下归谁。 */
export interface SectorOwnership {
  id: number;
  name: string;
  package: string;
  owner: string | null;
  rank: number | null;
  /**
   * 链上一个都不在线。**必须当成一种显式状态画出来** —— 「没人管」和「没查过」在地图上
   * 长得一样，而它们是两件事。
   */
  uncovered: boolean;
}

/** 一个席位管着哪些扇区、哪些机场。 */
export interface PositionCoverage {
  callsign: string;
  sectors: number[];
  airports: string[];
}

/** top-down 解析的两个方向。 */
export interface Resolution {
  sectors: SectorOwnership[];
  positions: PositionCoverage[];
}

export interface Fix {
  ident: string;
  lat: number;
  lon: number;
  fir: string | null;
  /**
   * ICAO 区域码和点的种类，Navigraph 的行才有，其余是 null。一个 FIR 的清单里同一个代号
   * 可以出现几次（NAIP 一行、Navigraph 区域里一行），靠这两列分开。老 can-db 不给。
   */
  region?: string | null;
  pointKind?: string | null;
}

/**
 * 一个机场的地面要素。只有一份：扇区包手工做的那份（OSM 派生，来自 Ground 仓库）。
 * 没有要素时接口回 404。
 */
export interface GroundData {
  icao: string;
  features: GroundFeature[];
  /** 署名。有要素就有值，画出要素时必须显示（ODbL）。 */
  attribution: string;
}

export interface GroundFeature {
  /** taxiway / parking_position / holding_position / apron / terminal / runway / aerodrome / shoulder / runway_marking / taxiway_label */
  kind: string;
  /** 代号，例如滑行道的 `W9`。多数机位没有。 */
  name?: string;
  widthM?: number;
  /** [纬, 经]。**可能只有一个点** —— 等待位置和一部分机位本来就是点。 */
  points: [number, number][];
}

/** `ground/source` 和 OSM 导入预览里的一条要素。字段名照 can-db 的 `aip.GroundSourceFeature`。 */
export interface GroundSourceFeature {
  kind: string;
  name: string | null;
  width_m: number | null;
  /** [纬, 经]。 */
  points: [number, number][];
}

/** 一次 OSM 转换的统计。字段名照 can-db 的 `aip.GroundOSMStats`。 */
export interface GroundOsmStats {
  /** 每类要素的条数。 */
  kinds: Record<string, number>;
  /** 带代号的要素条数。 */
  named: number;
  /** 没导入的元素，键是 `style=…` 或 `aeroway=…`。 */
  skipped: Record<string, number>;
  /** 找不到要素可挂的标注点。 */
  unmatched_labels: number;
}

/** `POST .../ground/osm?dry_run=1` 的返回。 */
export interface GroundOsmPreview {
  icao: string;
  /** 库里现有的要素条数。 */
  existing: number;
  features: GroundSourceFeature[];
  stats: GroundOsmStats;
}

/** `POST .../ground/osm` 写入后的返回。 */
export interface GroundOsmResult {
  icao: string;
  count: number;
  stats: GroundOsmStats;
}

function groundOsmPath(icao: string, query: string): string {
  const base = `/api/v1/aip/airports/${encodeURIComponent(icao)}/ground/osm`;
  return query ? `${base}?${query}` : base;
}

/** 预览一份 JOSM `.osm` 导入的结果，不写库。 */
export function previewGroundOsm(
  icao: string,
  xml: string,
): Promise<ApiResult<GroundOsmPreview>> {
  return api<GroundOsmPreview>(groundOsmPath(icao, "dry_run=1"), {
    method: "POST",
    headers: { "Content-Type": "application/xml" },
    body: xml,
  });
}

/**
 * 用一份 JOSM `.osm` 整份替换一个机场的地面要素（5 级）。
 * 不带 `overwrite` 时库里已有要素会得到 409。
 */
export function importGroundOsm(
  icao: string,
  xml: string,
  overwrite: boolean,
): Promise<ApiResult<GroundOsmResult>> {
  return api<GroundOsmResult>(
    groundOsmPath(icao, overwrite ? "overwrite=1" : ""),
    {
      method: "POST",
      headers: { "Content-Type": "application/xml" },
      body: xml,
    },
  );
}
