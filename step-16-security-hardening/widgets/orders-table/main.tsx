import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useStockroomApp } from "../shared/useStockroomApp";
import { OrdersTable } from "./OrdersTable";

// The OrdersTable widget: list_orders' result as a sortable, pageable table.
function Widget() {
  const { app, isConnected, error, toolInput, toolResult } = useStockroomApp("orders-table");
  if (error) return <p className="sr-error" role="alert">Couldn't connect to the host: {error.message}</p>;
  if (!isConnected) return <p className="sr-muted">Connecting…</p>;
  return <OrdersTable app={app} toolInput={toolInput} toolResult={toolResult} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Widget />
  </StrictMode>,
);
