import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useStockroomApp } from "../shared/useStockroomApp";
import { OrderForm } from "./OrderForm";

// The OrderForm widget: opened by start_order, it calls create_order itself.
function Widget() {
  const { app, isConnected, error, toolResult } = useStockroomApp("order-form");
  if (error) return <p className="sr-error" role="alert">Couldn't connect to the host: {error.message}</p>;
  if (!isConnected) return <p className="sr-muted">Connecting…</p>;
  return <OrderForm app={app} toolResult={toolResult} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Widget />
  </StrictMode>,
);
