import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getStaffRoleForUser } from "@/lib/editorialAuth";
import { Navigation } from "@/components/landing/Navigation";
import { Footer } from "@/components/landing/Footer";
import { AccountView } from "@/components/account/AccountView";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Reader Account",
  description:
    "View and manage your Reverend Insanity reading progress, saved bookmarks, and reader profile.",
  robots: {
    index: false,
    follow: false,
  },
};

export default async function AccountPage() {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/account");
  }

  const [{ data: profile }, { data: progress }, { data: bookmarks }, staffRole] =
    await Promise.all([
      supabase.from("profiles").select("*").eq("id", user.id).maybeSingle(),
      supabase.from("reading_progress").select("*").eq("user_id", user.id).maybeSingle(),
      supabase
        .from("bookmarks")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false }),
      getStaffRoleForUser(supabase, user),
    ]);

  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <Navigation />

      <main className="flex-1 py-8 sm:py-12">
        <AccountView
          user={user}
          profile={profile}
          initialProgress={progress}
          initialBookmarks={bookmarks || []}
          staffRole={staffRole}
        />
      </main>

      <Footer />
    </div>
  );
}
