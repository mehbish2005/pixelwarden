import React, { Suspense } from "react";
import { AuthCard } from "@/components/AuthCard";

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-white" />}>
      <AuthCard mode="reset" />
    </Suspense>
  );
}
