import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useStockroomApp } from "../shared/useStockroomApp";
import { TaskStatus } from "./TaskStatus";

// The TaskStatus widget: opened by generate_sales_report, it follows the run
// with get_report_status and then shows the finished report.
function Widget() {
  const { app, isConnected, error, toolInput, toolResult, toolCancelled } = useStockroomApp("task-status");
  if (error) return <p className="sr-error" role="alert">Couldn't connect to the host: {error.message}</p>;
  if (!isConnected) return <p className="sr-muted">Connecting…</p>;
  return <TaskStatus app={app} toolInput={toolInput} toolResult={toolResult} toolCancelled={toolCancelled} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Widget />
  </StrictMode>,
);
