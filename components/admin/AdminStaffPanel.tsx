"use client";

import React, { useState } from "react";
import Link from "next/link";
import { StaffRole } from "@/types/novel";
import {
  ShieldCheck,
  UserPlus,
  Trash2,
  ArrowLeft,
  CheckCircle2,
  Clock,
  AlertCircle,
  Loader2,
} from "lucide-react";

export interface StaffMemberRow {
  id: string;
  discord_username: string;
  user_id: string | null;
  role: StaffRole;
  added_by_username: string | null;
  created_at: string;
}

interface AdminStaffPanelProps {
  initialStaff: StaffMemberRow[];
  currentUsername: string;
}

const ROLE_LABELS: Record<StaffRole, { label: string; desc: string }> = {
  moderator: {
    label: "Moderator",
    desc: "Can edit/delete paragraphs, add poem/quote boxes, upload & insert illustrations",
  },
  translator: {
    label: "Translator",
    desc: "Can edit chapter prose, titles, poem boxes, and quote boxes",
  },
  artist: {
    label: "Artist",
    desc: "Can upload artwork and insert/remove illustration blocks in chapters",
  },
  admin: {
    label: "Admin",
    desc: "Full editorial access + manage staff roles",
  },
};

export function AdminStaffPanel({ initialStaff, currentUsername }: AdminStaffPanelProps) {
  const [staff, setStaff] = useState<StaffMemberRow[]>(initialStaff);
  const [discordUsername, setDiscordUsername] = useState("");
  const [role, setRole] = useState<StaffRole>("moderator");
  const [submitting, setSubmitting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "error" | "success"; message: string } | null>(
    null
  );

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = discordUsername.trim().replace(/^@+/, "");
    if (!trimmed) return;

    setSubmitting(true);
    setFeedback(null);

    try {
      const res = await fetch("/api/admin/staff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discordUsername: trimmed, role }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ type: "error", message: json.error || "Failed to add staff member." });
      } else if (json.member) {
        setStaff((prev) => {
          const exists = prev.some((m) => m.id === json.member.id);
          if (exists) return prev.map((m) => (m.id === json.member.id ? json.member : m));
          return [json.member, ...prev];
        });
        setDiscordUsername("");
        setFeedback({
          type: "success",
          message: `Added @${json.member.discord_username} as ${json.member.role}.`,
        });
      }
    } catch {
      setFeedback({ type: "error", message: "Network error while saving staff member." });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (member: StaffMemberRow) => {
    setRemovingId(member.id);
    setFeedback(null);

    try {
      const res = await fetch(`/api/admin/staff?id=${encodeURIComponent(member.id)}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback({ type: "error", message: json.error || "Failed to remove member." });
      } else {
        setStaff((prev) => prev.filter((m) => m.id !== member.id));
        setFeedback({
          type: "success",
          message: `Removed @${member.discord_username}.`,
        });
      }
    } catch {
      setFeedback({ type: "error", message: "Network error while removing member." });
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="mx-auto max-w-3xl px-4 sm:px-6 space-y-6 font-sans">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-[0.14em] text-accent mb-1">
            <ShieldCheck className="h-4 w-4" />
            <span>Editorial Admin</span>
          </div>
          <h1 className="font-serif text-2xl sm:text-3xl font-bold text-ink">
            Moderators, Translators &amp; Artists
          </h1>
          <p className="text-xs sm:text-sm text-muted mt-1">
            Add team members by their exact Discord username. They gain edit access automatically once signed in with Discord.
          </p>
        </div>

        <Link
          href="/read"
          className="btn-quiet min-h-[40px] rounded-xl px-3.5 py-2 text-xs font-medium inline-flex items-center gap-1.5"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to Reader</span>
        </Link>
      </div>

      {feedback && (
        <div
          role="status"
          className={`flex items-center gap-2 rounded-xl border px-4 py-3 text-xs font-medium ${
            feedback.type === "error"
              ? "border-danger/40 bg-danger/10 text-danger"
              : "border-accent/40 bg-accent/10 text-ink"
          }`}
        >
          {feedback.type === "error" ? (
            <AlertCircle className="h-4 w-4 flex-shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-accent flex-shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {/* Add Staff Form */}
      <form
        onSubmit={handleAdd}
        className="rounded-2xl border border-line bg-surface p-4 sm:p-6 shadow-sm space-y-4"
      >
        <h2 className="text-sm font-semibold text-ink">Add or Update Team Member</h2>

        <div className="grid grid-cols-1 sm:grid-cols-[1fr_170px_auto] gap-3">
          <div>
            <label htmlFor="dc-username" className="sr-only">
              Discord username
            </label>
            <input
              id="dc-username"
              type="text"
              value={discordUsername}
              onChange={(e) => setDiscordUsername(e.target.value)}
              placeholder="Discord username (e.g. john_doe)"
              className="field min-h-[44px] w-full rounded-xl px-3.5 text-sm"
              required
            />
          </div>

          <div>
            <label htmlFor="staff-role" className="sr-only">
              Role
            </label>
            <select
              id="staff-role"
              value={role}
              onChange={(e) => setRole(e.target.value as StaffRole)}
              className="field min-h-[44px] w-full rounded-xl px-3 text-sm"
            >
              <option value="moderator">Moderator</option>
              <option value="translator">Translator</option>
              <option value="artist">Artist</option>
              <option value="admin">Admin</option>
            </select>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="btn-primary min-h-[44px] rounded-xl px-5 text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <UserPlus className="h-4 w-4" />
            )}
            <span>Add Member</span>
          </button>
        </div>

        <p className="text-[11px] text-muted">{ROLE_LABELS[role].desc}</p>
      </form>

      {/* Staff List */}
      <div className="rounded-2xl border border-line bg-surface overflow-hidden shadow-sm">
        <div className="border-b border-line bg-paper px-4 sm:px-6 py-3 flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-[0.12em] text-muted">
            Active Team ({staff.length})
          </h2>
          <span className="text-[11px] font-mono text-muted">@{currentUsername}</span>
        </div>

        {staff.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted">
            No staff members added yet. Add a Discord username above.
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {staff.map((member) => {
              const isSelf = member.discord_username === currentUsername;
              return (
                <li
                  key={member.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-sm font-semibold text-ink">
                        @{member.discord_username}
                      </span>
                      <span className="rounded-full border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-accent">
                        {member.role}
                      </span>
                      {member.user_id ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-muted">
                          <CheckCircle2 className="h-3 w-3 text-accent" />
                          Linked
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] text-muted">
                          <Clock className="h-3 w-3" />
                          Awaiting login
                        </span>
                      )}
                    </div>
                    {member.added_by_username && (
                      <p className="text-[11px] text-muted mt-0.5">
                        Added by @{member.added_by_username}
                      </p>
                    )}
                  </div>

                  {!isSelf && (
                    <button
                      type="button"
                      onClick={() => handleRemove(member)}
                      disabled={removingId === member.id}
                      aria-label={`Remove ${member.discord_username}`}
                      className="btn-quiet min-h-[38px] rounded-xl px-3 text-xs text-danger hover:bg-danger/10 inline-flex items-center gap-1.5"
                    >
                      {removingId === member.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      <span>Remove</span>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
