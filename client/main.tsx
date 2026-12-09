// Quadricount PWA entry point. Built by esbuild into public/app.js (npm run build:client),
// which wrangler runs before every dev and deploy.
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { flush, syncOutbox } from "./outbox.ts";
import { queryClient } from "./queries.ts";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
syncOutbox();
flush();
