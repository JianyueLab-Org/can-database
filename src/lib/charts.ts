/**
 * 航图 PDF 的地址。
 *
 * `versionId` 是 can-db 的 `chart_file_version.id`（`Chart.id`）。can-db 按请求的 AIRAC
 * 与级别判断这张图是否属于胜出的那一组，被新一期取代或看不见的都是 404。走本站反代
 * （`pages/api/v1/[...path].ts` 的 `aip/charts/{id}/file`），cookie 由它转给 can-db。
 */
export function chartFileHref(versionId: number): string {
  return `/api/v1/aip/charts/${versionId}/file`;
}

/** 文件大小写成 KB / MB，给图名旁边的那一行小字。 */
export function chartSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
