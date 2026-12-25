import { LOCAL_CATALOG } from "./local-catalog";

export type SyncProfile = "full" | "carmina-mobile";

export const CARMINA_MOBILE_PATHS = [
  ".obsidian/**",
  "01_Карточки/**",
  "90_Индексы/**",
  "99_Служебное/Скрипты/Копировать для цитирования.md",
];

export interface SyncProfileDefinition {
  id: SyncProfile;
  name: string;
  description: string;
  includePaths: string[];
}

export const SYNC_PROFILES: SyncProfileDefinition[] = [
  {
    id: "full",
    name: "Full repository",
    description: "Complete GitHub working copy.",
    includePaths: ["**/*"],
  },
  {
    id: "carmina-mobile",
    name: "Carmina Mobile",
    description: "Reduced Obsidian working copy for Android.",
    includePaths: CARMINA_MOBILE_PATHS,
  },
];

export function pathMatchesProfile(path: string, profile: SyncProfile): boolean {
  // Reserved device-only projection, also excluded in the full profile.
  if (path === LOCAL_CATALOG || path.startsWith(LOCAL_CATALOG + "/")) return false;
  if (profile === "full") return true;

  return CARMINA_MOBILE_PATHS.some((pattern) => {
    if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -3);
      return path === prefix || path.startsWith(`${prefix}/`);
    }
    return path === pattern;
  });
}
