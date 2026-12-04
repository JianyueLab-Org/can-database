/**
 * 侧栏是一份数据，不是每个页面各自拼的一串链接。
 *
 * 和 can-portal / can-controller 的同名文件同一个形状：在 Astro 侧拼好，作为
 * props 进岛屿。
 */
import type { Translator } from "@/lib/i18n";
import type { IconName, NavItem } from "@jianyuelab-org/can-ui";
// Deep import, not the barrel: the barrel re-exports every Vue component in
// the package, and this file is imported by a bun:test file
// (`export/messages.test.ts`) that shares a process with `export/page.test.ts`'s
// happy-dom document. Loading the whole component tree here tore that
// document down from under the other file.
import type { SiteOrigins } from "@jianyuelab-org/can-ui/sites";
import { CAN_PORTAL_ORIGIN, CAN_WEB_ORIGIN } from "@/lib/config";

/**
 * 传给外壳的 dev/staging 覆盖。覆盖主站和门户两个：本地和 staging 上页脚、
 * `denied.astro` 列出的站会落在本环境自己的主站和门户，而不是永远指向线上。
 * 生产环境这两个变量本来就是线上地址，行为不变。
 */
export const SITE_ORIGINS: SiteOrigins = {
  web: CAN_WEB_ORIGIN,
  portal: CAN_PORTAL_ORIGIN,
};

/**
 * 侧栏：总览加三个分组（数据、工具、维护）。
 *
 * `/` 带斜杠是给 `isCurrentPath()` 看的：以斜杠结尾的条目只精确匹配，否则「总
 * 览」会在每一个子页面上都亮着。
 *
 * 航路在这里，是因为它读的是这批数据 —— 但**规划本身在 can-db**（`/aip/route`），
 * 这一页只是个入口。理由和总览那两个统计一样，见 AGENTS.md。
 */
const OVERVIEW = { key: "nav.overview", href: "/", icon: "home" } as const;

const GROUPS: Array<{
  key: string;
  icon: IconName;
  pages: Array<{ key: string; href: string; icon: IconName }>;
}> = [
  {
    key: "nav.groups.data",
    icon: "mapPin",
    pages: [
      { key: "nav.airports", href: "/airports", icon: "mapPin" },
      { key: "nav.fixes", href: "/fixes", icon: "signal" },
      { key: "nav.positions", href: "/positions", icon: "speakerWave" },
    ],
  },
  {
    key: "nav.groups.tools",
    icon: "map",
    pages: [
      { key: "nav.map", href: "/map", icon: "map" },
      { key: "nav.route", href: "/route", icon: "paperAirplane" },
    ],
  },
  {
    key: "nav.groups.maintenance",
    icon: "documentText",
    pages: [{ key: "nav.export", href: "/export", icon: "arrowDownTray" }],
  },
];

/** 发布管理：只对 5 级挂进「维护」分组，排在导出前面。 */
const PUBLICATIONS = {
  key: "nav.publications",
  href: "/publications",
  icon: "documentText",
} as const;

/**
 * 侧栏只按一条分档：**写权限**。
 *
 * 能打开这个站的只有 2、4、5 三级（`canUseConsole`，见 `lib/config.ts`）—— 1 和 3
 * 是「调用」那一档，根本进不来。
 *
 * **许可轴**不分页：4 和 5 看得到官方汇编，2 看不到 ——**那是数据的多少，不是页面的多
 * 少**，每一页按自己拿到的数据渲染就够了。
 *
 * **写权限**分：发布管理（`/publications`，历史、编辑、恢复）背后的每一条 can-db 路由都走
 * `withWrite`，别的级别打开它只会是 404 页。所以 `manage`（`canManage(aipAccess)`，即
 * `aipAccess === ACCESS_MANAGE`）为真时才把它挂进「维护」。一个点下去必然 404 的入口，会被
 * 当成坏掉的页面。
 *
 * **别去问 can-db 要一个 `tier`。** can-db 只是把 cookie 原样转给 can-api 的
 * `GET /api/v1/auth/session`，回来的是成员本身（`rating`、`aipAccess`），判断也是它自己的
 * `CanRead()` / `CanWrite()`。分档用的是中间件已经解出来的 `aipAccess` 加 `lib/config.ts`
 * 里那张表 —— 那是这个站唯一的一份；别在侧栏里另写一套梯子。
 *
 * **不要加指向不存在功能的入口。** 一个点下去只有占位的入口，会被当成坏掉的页
 * 面，而不是还没做的页面。can-efb 的四个占位页把这条写得很清楚。
 */
export function buildNavigation(t: Translator, manage = false): NavItem[] {
  return [
    { name: t(OVERVIEW.key), href: OVERVIEW.href, icon: OVERVIEW.icon },
    ...GROUPS.map((group) => ({
      name: t(group.key),
      icon: group.icon,
      children: [
        ...(manage && group.key === "nav.groups.maintenance"
          ? [PUBLICATIONS]
          : []),
        ...group.pages,
      ].map((page) => ({
        name: t(page.key),
        href: page.href,
        icon: page.icon,
      })),
    })),
  ];
}
