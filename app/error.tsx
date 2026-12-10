"use client";

import Link from "next/link";

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="error-state" role="alert">
      <span className="error-state-badge">! Temporary issue</span>
      <h1>Something went wrong loading this view</h1>
      <p>
        {error.message?.trim()
          ? error.message
          : "Flock hit an unexpected error talking to your database. Your closet data is safe."}
      </p>
      <div className="error-state-actions">
        <button type="button" className="button" onClick={reset}>
          Try again
        </button>
        <Link href="/" className="button button-quiet">
          Back to Closet
        </Link>
      </div>
    </div>
  );
}
