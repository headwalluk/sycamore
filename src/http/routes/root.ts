/**
 * GET / — API landing page.
 *
 * Serves a self-contained HTML page with the Sycamore logo, version,
 * system status, and navigation links. All CSS and SVG are inline —
 * no external dependencies or static file serving required.
 *
 * Brand palette:
 *   Scorched Oil  #0A0A0A  — page background
 *   Midnight Ash  #151515  — card / panel surface
 *   Lodge Red     #990000  — primary accent (seed node)
 *   Ghostwood Ash #E5E7EB  — text, borders, tree nodes
 *   Sycamore Bark #D4C4B7  — warm secondary (unused here)
 *   Terminal Green #10B981  — status indicators
 *
 * Typography:
 *   Cinzel    — brand wordmark (Google Fonts, loaded inline)
 *   Inter     — body / UI text
 *   Fira Code — version / metadata
 *
 * Content-negotiation: if the request accepts HTML, serve the page.
 * Otherwise fall back to the JSON response (for curl, scripts, etc.).
 */

import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { PROJECT } from "../../constants.js";
import { rethrowUnlessErrno } from "../../lib/expected-errors.js";

/** Brand icon SVG — the sycamore tree graph from the brand kit. */
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="180" height="180" fill="none">
  <defs>
    <radialGradient id="grad" cx="50" cy="60" r="9" gradientUnits="userSpaceOnUse">
      <stop stop-color="#FF5555" stop-opacity="0.5"/>
      <stop offset="1" stop-color="#660000" stop-opacity="1"/>
    </radialGradient>
  </defs>
  <!-- Hexagonal boundary -->
  <polygon points="50,8 88,30 88,70 50,92 12,70 12,30"
    stroke="#E5E7EB" stroke-width="0.5" opacity="0.15" fill="none"/>
  <polygon points="50,15 80,32 80,68 50,85 20,68 20,32"
    stroke="#E5E7EB" stroke-width="0.5" opacity="0.05" fill="none"/>
  <!-- Branches -->
  <path d="M50,90 V60 M50,60 L30,45 M50,60 V40 M50,60 L70,45
    M30,45 L18,28 M30,45 L32,25 M50,40 L45,18 M50,40 L55,18
    M70,45 L68,25 M70,45 L82,28"
    stroke="#E5E7EB" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
  <!-- Leaf nodes -->
  <circle cx="18" cy="28" r="3" fill="#E5E7EB"/>
  <circle cx="32" cy="25" r="3" fill="#E5E7EB"/>
  <circle cx="45" cy="18" r="3" fill="#E5E7EB"/>
  <circle cx="55" cy="18" r="3" fill="#E5E7EB"/>
  <circle cx="68" cy="25" r="3" fill="#E5E7EB"/>
  <circle cx="82" cy="28" r="3" fill="#E5E7EB"/>
  <!-- Branch nodes -->
  <circle cx="30" cy="45" r="4" fill="#E5E7EB"/>
  <circle cx="50" cy="40" r="4" fill="#E5E7EB"/>
  <circle cx="70" cy="45" r="4" fill="#E5E7EB"/>
  <!-- Root node -->
  <circle cx="50" cy="90" r="4" fill="#E5E7EB"/>
  <!-- Central core (SOUL.md / The Agent) -->
  <circle cx="50" cy="60" r="9" fill="#990000"/>
  <circle cx="50" cy="60" r="9" fill="url(#grad)" opacity="0.8"/>
</svg>`;

function buildHtml(): string {
  const year = new Date().getFullYear();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sycamore API</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@500&family=Fira+Code:wght@400&family=Inter:wght@300;400;500&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI',
        Roboto, sans-serif;
      background: #0A0A0A;
      color: #E5E7EB;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      -webkit-font-smoothing: antialiased;
    }

    .card {
      background: #151515;
      border: 1px solid rgba(255, 255, 255, 0.05);
      border-radius: 16px;
      padding: 48px 40px 36px;
      max-width: 480px;
      width: 90%;
      text-align: center;
      box-shadow: 0 4px 32px rgba(0, 0, 0, 0.5);
    }

    .logo { margin-bottom: 12px; }

    .wordmark {
      font-family: 'Cinzel', serif;
      font-size: 26px;
      font-weight: 500;
      letter-spacing: 0.2em;
      text-transform: uppercase;
      color: #E5E7EB;
      margin-bottom: 6px;
    }

    .version {
      font-family: 'Fira Code', monospace;
      font-size: 13px;
      color: rgba(229, 231, 235, 0.5);
      letter-spacing: 0.05em;
      text-transform: uppercase;
      margin-bottom: 20px;
    }

    .tagline {
      font-size: 15px;
      font-weight: 300;
      color: rgba(229, 231, 235, 0.6);
      line-height: 1.5;
      margin-bottom: 24px;
    }

    .status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: rgba(16, 185, 129, 0.08);
      border: 1px solid rgba(16, 185, 129, 0.25);
      border-radius: 20px;
      padding: 6px 16px;
      font-size: 14px;
      color: #10B981;
      margin-bottom: 28px;
    }

    .status-dot {
      width: 8px;
      height: 8px;
      background: #10B981;
      border-radius: 50%;
      box-shadow: 0 0 8px rgba(16, 185, 129, 0.5);
    }

    .links {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-bottom: 28px;
    }

    .links a {
      display: block;
      padding: 12px 16px;
      background: transparent;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      color: #E5E7EB;
      text-decoration: none;
      font-size: 14px;
      font-weight: 400;
      transition: border-color 0.15s, background 0.15s;
    }

    .links a:hover {
      background: rgba(255, 255, 255, 0.03);
      border-color: rgba(255, 255, 255, 0.15);
    }

    .footer {
      font-family: 'Fira Code', monospace;
      font-size: 11px;
      color: rgba(229, 231, 235, 0.3);
      letter-spacing: 0.03em;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">${LOGO_SVG}</div>
    <div class="wordmark">Sycamore</div>
    <div class="version">Version ${PROJECT.VERSION}</div>
    <div class="tagline">Self-hosted, always-on AI agent</div>
    <div class="status"><span class="status-dot"></span> System Operational</div>
    <div class="links">
      <a href="/health">Health Check</a>
    </div>
    <div class="footer">&copy; ${year} Sycamore</div>
  </div>
</body>
</html>`;
}

export interface RootRouteDeps {
  /** Path to the avatar/favicon file (e.g. ~/.sycamore/avatar.png). */
  avatarPath?: string;
}

export function rootRoute(deps: RootRouteDeps = {}): (server: FastifyInstance) => Promise<void> {
  return async (server: FastifyInstance): Promise<void> => {
    server.get("/", async (request, reply) => {
      // Content negotiation: HTML for browsers, JSON for scripts.
      const accept = request.headers.accept ?? "";
      if (accept.includes("text/html")) {
        void reply.type("text/html; charset=utf-8");
        return buildHtml();
      }

      return {
        name: PROJECT.NAME,
        version: PROJECT.VERSION,
        status: "ok",
      };
    });

    // Serve the avatar as favicon.
    if (deps.avatarPath) {
      const avatarPath = deps.avatarPath;
      server.get("/favicon.png", async (unusedRequest, reply) => {
        try {
          const data = readFileSync(avatarPath);
          void reply.type("image/png").send(data);
        } catch (error) {
          rethrowUnlessErrno(error, "ENOENT");
          void reply.status(404).send();
        }
      });
    }
  };
}
