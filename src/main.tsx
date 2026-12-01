import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import { ErrorBoundary } from "./components/ErrorBoundary"
import "./index.css"

if (
  !window.desktop
  && "serviceWorker" in navigator
  && (window.location.protocol === "https:" || window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")
) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => { /* ignore registration errors */ })
  })
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
