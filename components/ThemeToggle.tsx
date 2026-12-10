"use client";

import { useEffect, useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";

const STORAGE_KEY = "flock-theme";

export function applyThemeChoice(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === "light" || choice === "dark") {
    root.dataset.theme = choice;
    try {
      window.localStorage.setItem(STORAGE_KEY, choice);
    } catch {
      // ignore private-mode storage errors
    }
  } else {
    delete root.dataset.theme;
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  window.dispatchEvent(new CustomEvent("flock-theme-change", { detail: choice }));
}

export function readStoredTheme(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    // ignore
  }
  return "system";
}

const NEXT: Record<ThemeChoice, ThemeChoice> = {
  system: "dark",
  dark: "light",
  light: "system",
};

const LABEL: Record<ThemeChoice, string> = {
  system: "Auto",
  light: "Light",
  dark: "Dark",
};

export default function ThemeToggle() {
  const [choice, setChoice] = useState<ThemeChoice>("system");

  useEffect(() => {
    setChoice(readStoredTheme());
    const onChange = (e: Event) => {
      const next = (e as CustomEvent<ThemeChoice>).detail;
      if (next === "system" || next === "light" || next === "dark") {
        setChoice(next);
      }
    };
    window.addEventListener("flock-theme-change", onChange);
    return () => window.removeEventListener("flock-theme-change", onChange);
  }, []);

  const cycle = () => {
    const next = NEXT[choice];
    setChoice(next);
    applyThemeChoice(next);
  };

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={cycle}
      aria-label={`Color theme: ${LABEL[choice]}. Switch to ${LABEL[NEXT[choice]]}.`}
      title={`Theme: ${LABEL[choice]} (click to switch to ${LABEL[NEXT[choice]]})`}
    >
      <span className="theme-toggle-icon" aria-hidden="true">
        {choice === "dark" ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
          </svg>
        ) : choice === "light" ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
        ) : (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3v18a9 9 0 0 0 0-18z" fill="currentColor" />
          </svg>
        )}
      </span>
      <span className="theme-toggle-label">{LABEL[choice]}</span>
    </button>
  );
}
