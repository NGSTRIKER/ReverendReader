import { redirect } from "next/navigation";
import Link from "next/link";
import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { extractUserDiscordUsername, getStaffRoleForUser } from "@/lib/editorialAuth";
import { Navigation } from "@/components/landing/Navigation";
import { Footer } from "@/components/landing/Footer";
import { AdminStaffPanel, StaffMemberRow } from "@/components/admin/AdminStaffPanel";

export const metadata: Metadata = {
  title: "Editorial Admin",
  robots: { index: false, follow: false },
};

export default async function AdminPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/admin");
  }

  const role = await getStaffRoleForUser(supabase, user);
  const currentUsername = extractUserDiscordUsername(user);

  if (role !== "admin") {
    return (
      <div className="flex min-h-screen flex-col bg-paper text-ink font-sans">
        <Navigation />
        <main className="flex-1 flex items-center justify-center px-4 py-16">
          <div className="max-w-md rounded-2xl border border-line bg-surface p-6 text-center space-y-3 shadow-sm">
            <h1 className="font-serif text-xl font-bold text-ink">Admin Access Required</h1>
            <p className="text-xs sm:text-sm text-muted">
              Signed in as <span className="font-mono text-ink">@{currentUsername || "unknown"}</span>.
              Only designated admins in <code className="font-mono">staff_roles</code> (or{" "}
              <code className="font-mono">ADMIN_DISCORD_USERNAMES</code>) can manage team roles.
            </p>
            <div className="pt-2">
              <Link href="/read" className="btn-primary rounded-xl px-4 py-2 text-xs font-semibold">
                Return to Reader
              </Link>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  const { data: staffRows } = await supabase
    .from("staff_roles")
    .select("id, discord_username, user_id, role, added_by_username, created_at")
    .order("created_at", { ascending: false });

  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <Navigation />
      <main className="flex-1 py-8 sm:py-12">
        <AdminStaffPanel
          initialStaff={(staffRows as StaffMemberRow[]) || []}
          currentUsername={currentUsername}
        />
      </main>
      <Footer />
    </div>
  );
}
