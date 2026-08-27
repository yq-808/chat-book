import "./lib/theme.css";
import { createRoot } from "react-dom/client";
import Notebook from "./pages/Notebook";

// Deliberately no <StrictMode>: it double-invokes effects in dev, and the
// picker deals a card on mount — a doubled mount would burn a topic and show
// the second one, which is a confusing thing to debug and a wasted draw.
createRoot(document.getElementById("app")!).render(<Notebook />);
