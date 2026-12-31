import "./lib/theme.css";
import { createRoot } from "react-dom/client";
import Pick from "./pages/Pick";

// Deliberately no <StrictMode>: it double-invokes effects in dev, and the
// picker deals a card on mount.
createRoot(document.getElementById("app")!).render(<Pick />);

if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}
