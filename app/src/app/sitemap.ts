import type { MetadataRoute } from "next";
import { BUG_PLAYBOOK } from "@/lib/bug-playbook";

export default function sitemap(): MetadataRoute.Sitemap {
  const baseUrl = (
    process.env.NEXT_PUBLIC_APP_URL || "https://pixelwarden.onrender.com"
  ).replace(/\/+$/, "");

  const now = new Date();
  const staticRoutes = [
    "",
    "/docs",
    "/pricing",
    "/partners",
    "/support",
    "/privacy",
    "/terms",
    "/login",
    "/signup",
  ];

  const coreEntries: MetadataRoute.Sitemap = staticRoutes.map((route) => ({
    url: `${baseUrl}${route}`,
    lastModified: now,
    changeFrequency: route === "" || route === "/docs" ? "daily" : "weekly",
    priority: route === "" ? 1.0 : route === "/docs" ? 0.9 : 0.7,
  }));

  const docEntries: MetadataRoute.Sitemap = BUG_PLAYBOOK.map((guide) => ({
    url: `${baseUrl}/docs/${guide.slug}`,
    lastModified: now,
    changeFrequency: "weekly",
    priority: 0.85,
  }));

  return [...coreEntries, ...docEntries];
}
