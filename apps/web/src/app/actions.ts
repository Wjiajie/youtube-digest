"use server";

import { redirect } from "next/navigation";

import { createServerSupabase } from "@/lib/supabase/server";

export async function logoutAction() {
  let destination = "/login";
  try {
    const supabase = await createServerSupabase();
    // Preserve the existing all-session scope. A provider failure can clear
    // this browser's cookie without confirming remote session revocation.
    const { error } = await supabase.auth.signOut({ scope: "global" });
    if (error) destination = "/auth/logout-recovery";
  } catch {
    destination = "/auth/logout-recovery";
  }
  redirect(destination);
}
