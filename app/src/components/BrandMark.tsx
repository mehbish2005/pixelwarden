"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

interface BrandMarkProps {
  size?: "sm" | "md" | "lg";
  tone?: "dark" | "light";
  animated?: boolean;
}

/**
 * PixelWarden Pure Typographic BrandMark:
 * - Bigger display typography with signature Signal Emerald pixel dot
 * - Replays the full typing + caret-to-pixel snap animation:
 *   1. Every time a page opens / navigates back to home
 *   2. Automatically every 10 seconds
 *   3. Immediately on hover (debounced cleanly so it never stutters mid-run)
 */
export function BrandMark({
  size = "md",
  tone = "dark",
  animated = true,
}: BrandMarkProps) {
  const pathname = usePathname();
  const [playCount, setPlayCount] = useState(0);
  const lastTriggerRef = useRef<number>(0);

  const replay = useCallback(() => {
    if (!animated) return;
    const now = Date.now();
    // Prevent stuttering if hovered while the 1.25s typing sequence is mid-flight
    if (now - lastTriggerRef.current < 1350) return;
    lastTriggerRef.current = now;
    setPlayCount((c) => c + 1);
  }, [animated]);

  // Replay whenever route changes (e.g. clicking back to home)
  useEffect(() => {
    if (!animated) return;
    lastTriggerRef.current = Date.now();
    setPlayCount((c) => c + 1);
  }, [pathname, animated]);

  // Replay cleanly every 10 seconds
  useEffect(() => {
    if (!animated) return;
    const timer = setInterval(() => {
      lastTriggerRef.current = Date.now();
      setPlayCount((c) => c + 1);
    }, 10000);
    return () => clearInterval(timer);
  }, [animated]);

  const sizeClass =
    size === "lg"
      ? "text-[28px] sm:text-[31px]"
      : size === "sm"
        ? "text-[20px] sm:text-[21px]"
        : "text-[23px] sm:text-[25px]";

  const primaryColor = tone === "light" ? "text-white" : "text-[#0A0A0A]";
  const secondaryColor = tone === "light" ? "text-[#A3A3A3]" : "text-[#52525B]";
  const pixelColor = tone === "light" ? "bg-[#10B981]" : "bg-[#059669]";

  return (
    <span
      onMouseEnter={replay}
      onClick={replay}
      className={`pw-wordmark-wrap inline-flex select-none items-baseline pr-3 ${primaryColor}`}
      aria-label="PixelWarden"
    >
      <span
        key={animated ? playCount : "static"}
        className={`relative inline-block font-display leading-none tracking-[-0.04em] ${sizeClass} ${
          animated ? "pw-wordmark-animated" : ""
        }`}
      >
        <span className="pw-wordmark-text">
          <span className="font-semibold">Pixel</span>
          <span className={`font-normal ${secondaryColor}`}>Warden</span>
        </span>
        <span
          className={`pw-wordmark-pixel ${pixelColor}`}
          aria-hidden="true"
        />
      </span>
    </span>
  );
}
