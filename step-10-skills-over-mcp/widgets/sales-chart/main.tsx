import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useStockroomApp } from "../shared/useStockroomApp";
import { SalesChart } from "./SalesChart";

// The SalesChart widget: get_sales_summary's result as a chart.
function Widget() {
  const { isConnected, error, toolResult } = useStockroomApp("sales-chart");
  if (error) return <p className="sr-error" role="alert">Couldn't connect to the host: {error.message}</p>;
  if (!isConnected) return <p className="sr-muted">Connecting…</p>;
  return <SalesChart toolResult={toolResult} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Widget />
  </StrictMode>,
);
