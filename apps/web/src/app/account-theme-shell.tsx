import type { PropsWithChildren } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ThemeSurface } from "@blueprint/ui/theme";

export async function AccountThemeShell({ children }: PropsWithChildren<{
  accountId?: string;
  client?: SupabaseClient;
}>) {
  return <ThemeSurface theme="cyberpunk">{children}</ThemeSurface>;
}
