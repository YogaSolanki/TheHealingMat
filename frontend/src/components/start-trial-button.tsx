"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useAuthModal } from "@/components/auth-modal-provider";

type StartTrialButtonProps = {
  children: ReactNode;
  className?: string;
  /** Kept for call-site compatibility; trial CTA always uses children. */
  membershipLabel?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "type" | "children">;

export function StartTrialButton({
  children,
  className = "",
  membershipLabel: _membershipLabel,
  ...props
}: StartTrialButtonProps) {
  const { openAuth } = useAuthModal();

  return (
    <button
      type="button"
      onClick={() => openAuth("signup", { intent: "trial" })}
      className={`cursor-pointer ${className}`.trim()}
      {...props}
    >
      {children}
    </button>
  );
}
