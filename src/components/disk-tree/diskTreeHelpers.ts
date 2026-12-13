// Shared option definitions, formatting helpers, and types for DiskTree analyzer views.
import type { TreemapItem } from "disk-tree";
import { t } from "../../i18n";
import type { DiskTreeMetric, DiskTreeSort, DiskTreeWorkerPreset } from "../../store";
import type { DiskTreeAgeKey, IconName } from "../../ui";

export const AGE_BUCKETS: readonly { key: DiskTreeAgeKey; label: () => string; maxSecs: number }[] = [
  { key: "age-recent", label: () => t("diskTree.ageBucketRecent"), maxSecs: 7 * 86400 },
  { key: "age-month", label: () => t("diskTree.ageBucketMonth"), maxSecs: 30 * 86400 },
  { key: "age-quarter", label: () => t("diskTree.ageBucketQuarter"), maxSecs: 180 * 86400 },
  { key: "age-year", label: () => t("diskTree.ageBucketYear"), maxSecs: 365 * 86400 },
  { key: "age-old", label: () => t("diskTree.ageBucketOld"), maxSecs: 3 * 365 * 86400 },
  { key: "age-ancient", label: () => t("diskTree.ageBucketAncient"), maxSecs: Number.POSITIVE_INFINITY },
];

export const METRIC_OPTIONS: { id: DiskTreeMetric; label: () => string }[] = [
  { id: "size", label: () => t("diskTree.metricSize") },
  { id: "files", label: () => t("diskTree.metricFiles") },
];

export const SORT_OPTIONS: { id: DiskTreeSort; label: () => string; shortLabel: () => string }[] = [
  { id: "metric", label: () => t("diskTree.sortLargestDefault"), shortLabel: () => t("diskTree.sortLargest") },
  { id: "oldest", label: () => t("diskTree.sortOldestMenu"), shortLabel: () => t("diskTree.sortOldest") },
  { id: "newest", label: () => t("diskTree.sortNewestMenu"), shortLabel: () => t("diskTree.sortNewest") },
];

export function sortShortLabel(sort: DiskTreeSort, metric: DiskTreeMetric): string {
  if (sort === "metric") {
    return metric === "files" ? t("diskTree.sortMostFiles") : t("diskTree.sortLargest");
  }
  return SORT_OPTIONS.find((s) => s.id === sort)?.shortLabel() ?? t("diskTree.sortLargest");
}

export function sortMenuLabel(sort: DiskTreeSort, metric: DiskTreeMetric): string {
  if (sort === "metric") {
    return metric === "files" ? t("diskTree.sortMostFilesDefault") : t("diskTree.sortLargestDefault");
  }
  return SORT_OPTIONS.find((s) => s.id === sort)?.label() ?? t("diskTree.sortLargestDefault");
}

export const WORKER_PRESETS: { id: DiskTreeWorkerPreset; label: () => string }[] = [
  { id: "miser", label: () => t("diskTree.workerMiser") },
  { id: "balanced", label: () => t("diskTree.workerBalanced") },
  { id: "aggressive", label: () => t("diskTree.workerAggressive") },
  { id: "max", label: () => t("diskTree.workerMax") },
];

export function ageBucketKey(modifiedSecs: number, nowSecs: number): DiskTreeAgeKey {
  if (!modifiedSecs || modifiedSecs <= 0) return AGE_BUCKETS[AGE_BUCKETS.length - 1].key;
  const age = Math.max(0, nowSecs - modifiedSecs);
  for (const bucket of AGE_BUCKETS) {
    if (age <= bucket.maxSecs) return bucket.key;
  }
  return AGE_BUCKETS[AGE_BUCKETS.length - 1].key;
}

export function formatRelativeAge(modifiedSecs: number, nowSecs: number): string {
  if (!modifiedSecs || modifiedSecs <= 0) return t("diskTree.ageUnknown");
  const age = Math.max(0, Math.floor(nowSecs - modifiedSecs));
  if (age < 3600) return t("diskTree.ageMin", { n: Math.max(1, Math.floor(age / 60)) });
  if (age < 86400) return t("diskTree.ageHour", { n: Math.floor(age / 3600) });
  const days = Math.floor(age / 86400);
  if (days < 30) return t("diskTree.ageDay", { n: days });
  const months = Math.floor(days / 30);
  if (months < 12) return t("diskTree.ageMonth", { n: months });
  const years = Math.floor(days / 365);
  return t("diskTree.ageYear", { n: years });
}

export function workerPresetLabel(preset: DiskTreeWorkerPreset): string {
  return WORKER_PRESETS.find((p) => p.id === preset)?.label() ?? t("diskTree.workerBalanced");
}

export interface EnrichedTreemapItem extends TreemapItem {
  colorKey: string;
  groupHeader: string;
  parentName: string;
  topPath: string;
}

export type DedupeSelectPolicy = "keepOldest" | "keepNewest" | "keepShortest" | "keepLongest";

export const DEDUPE_MIN_SIZE_OPTIONS: readonly { bytes: number; label: string }[] = [
  { bytes: 1024, label: "1 KB" },
  { bytes: 64 * 1024, label: "64 KB" },
  { bytes: 1024 * 1024, label: "1 MB" },
  { bytes: 10 * 1024 * 1024, label: "10 MB" },
  { bytes: 100 * 1024 * 1024, label: "100 MB" },
];

export const HEALTH_AGE_OPTIONS: readonly { days: number; label: () => string }[] = [
  { days: 7, label: () => t("diskTree.health.age7d") },
  { days: 30, label: () => t("diskTree.health.age30d") },
  { days: 90, label: () => t("diskTree.health.age90d") },
];

export function dedupeMinSizeLabel(bytes: number): string {
  const found = DEDUPE_MIN_SIZE_OPTIONS.find((o) => o.bytes === bytes);
  if (found) return found.label;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function dedupeIneligibleReasonText(reason: string): string {
  switch (reason) {
    case "cross_volume":
      return t("diskTree.dedupe.reasonCrossVolume");
    case "non_ntfs":
      return t("diskTree.dedupe.reasonNonNtfs");
    case "cloud_sync":
      return t("diskTree.dedupe.reasonCloudSync");
    case "protected_path":
      return t("diskTree.dedupe.reasonProtectedPath");
    case "vcs_internal":
      return t("diskTree.dedupe.reasonVcsInternal");
    case "encrypted_or_system":
      return t("diskTree.dedupe.reasonEncrypted");
    case "link_limit":
      return t("diskTree.dedupe.reasonLinkLimit");
    default:
      return reason;
  }
}

export function healthCategoryLabel(category: string): string {
  switch (category) {
    case "dev_cache":
      return t("diskTree.health.catDevCache");
    case "old_installer":
      return t("diskTree.health.catOldInstaller");
    case "extracted_archive":
      return t("diskTree.health.catExtractedArchive");
    case "temp_logs":
      return t("diskTree.health.catTempLogs");
    default:
      return t("diskTree.health.catAll");
  }
}

export function healthCategoryIcon(category: string): IconName {
  switch (category) {
    case "dev_cache":
      return "file-code";
    case "old_installer":
      return "file-terminal";
    case "extracted_archive":
      return "file-archive";
    case "temp_logs":
      return "file-text";
    default:
      return "shield";
  }
}

export function healthRuleLabel(ruleId: string): string {
  switch (ruleId) {
    case "rust_target":
      return t("diskTree.health.ruleRustTarget");
    case "maven_target":
      return t("diskTree.health.ruleMavenTarget");
    case "node_modules":
      return t("diskTree.health.ruleNodeModules");
    case "frontend_cache":
      return t("diskTree.health.ruleFrontendCache");
    case "build_output":
      return t("diskTree.health.ruleBuildOutput");
    case "python_cache":
      return t("diskTree.health.rulePythonCache");
    case "python_venv":
      return t("diskTree.health.rulePythonVenv");
    case "gradle_cache":
      return t("diskTree.health.ruleGradleCache");
    case "cocoapods":
      return t("diskTree.health.ruleCocoapods");
    case "xcode_derived":
      return t("diskTree.health.ruleXcodeDerived");
    case "dotnet_build":
      return t("diskTree.health.ruleDotnetBuild");
    case "vs_cache":
      return t("diskTree.health.ruleVsCache");
    case "cmake_build":
      return t("diskTree.health.ruleCmakeBuild");
    case "old_installer_pkg":
      return t("diskTree.health.ruleOldInstallerPkg");
    case "old_installer_exe":
      return t("diskTree.health.ruleOldInstallerExe");
    case "old_iso_image":
      return t("diskTree.health.ruleOldIsoImage");
    case "extracted_archive":
      return t("diskTree.health.ruleExtractedArchive");
    case "crash_dump":
      return t("diskTree.health.ruleCrashDump");
    case "temp_file":
      return t("diskTree.health.ruleTempFile");
    case "large_log":
      return t("diskTree.health.ruleLargeLog");
    case "stale_backup":
      return t("diskTree.health.ruleStaleBackup");
    default:
      return ruleId;
  }
}

export function isEditableCategory(category: string): boolean {
  return category === "code" || category === "document";
}

export function itemIcon(isDir: boolean, category: string): IconName {
  if (isDir) return "folder";
  switch (category) {
    case "media":
      return "film";
    case "code":
      return "file-code";
    case "archive":
      return "file-archive";
    case "document":
      return "file-text";
    case "app":
      return "file-terminal";
    default:
      return "file";
  }
}
