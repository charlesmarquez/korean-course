import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// The writing square in index.html is already moving. The app's own one goes on from the same moment.
const pen = rootEl.querySelector(".geul i")?.getAnimations()[0];
if (pen) (window as { penClock?: number }).penClock = Number(pen.startTime ?? document.timeline.currentTime ?? 0);

// What the course opens with is asked for right away, while its script is still being read. Without an answer the course asks by itself.
// With it goes which list of recordings this phone has kept, so the Space sends it only when it has changed (store.open in app/index.src.html).
const voiceKept = () => { try { return localStorage.getItem("course.voice")?.split("|", 1)[0] || undefined; } catch { return undefined; } };
(window as { courseOpening?: Promise<unknown> }).courseOpening = fetch("./actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "open_course", args: { voice_at: voiceKept() } }) })
  .then((r) => (r.ok ? r.json() : null)).catch(() => null);

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={spaceQueryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <App />
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
