import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Each widget's single, self-contained HTML file, built by
// `npm run build:widgets` (scripts/build-widgets.ts) and bundled into the
// Worker as text. Nothing is fetched at run time.
import orderFormHtml from "../../dist-widgets/order-form.html?raw";
import ordersTableHtml from "../../dist-widgets/orders-table.html?raw";
import salesChartHtml from "../../dist-widgets/sales-chart.html?raw";
import taskStatusHtml from "../../dist-widgets/task-status.html?raw";

// The ui:// address of each widget. A tool points at one of these in its
// _meta.ui.resourceUri, and the host reads the resource to render the widget.
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
} as const;

// The name and description are for hosts that show resources to the user or
// the model. Which widget appears is decided by the tool the model calls.
const WIDGETS = [
  {
    uri: WIDGET_URIS.ordersTable,
    name: "Orders table",
    description: "An interactive table of individual orders, sortable by date or total, with paging. Shown by list_orders.",
    html: ordersTableHtml,
  },
  {
    uri: WIDGET_URIS.salesChart,
    name: "Sales chart",
    description: "A chart of sales totals: columns over time by month, or ranked bars by product or customer. Shown by get_sales_summary.",
    html: salesChartHtml,
  },
  {
    uri: WIDGET_URIS.orderForm,
    name: "Order form",
    description: "A form to pick a customer and products, preview the priced order and place it. Shown by start_order; it calls create_order.",
    html: orderFormHtml,
  },
  {
    uri: WIDGET_URIS.taskStatus,
    name: "Report status",
    description: "A yearly sales report's progress while it is made, then the finished report. Shown by generate_sales_report; it follows the report with get_report_status.",
    html: taskStatusHtml,
  },
];

// Registers every widget as an MCP Apps resource (mime type
// text/html;profile=mcp-app). The HTML is the same for every company: it holds
// no data, only code; each company's data arrives later in the tool result.
// The CSP is empty: a widget makes no network requests of its own, and asks
// for data only by calling tools through the host.
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { csp: {} } } },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { csp: {} } } }],
      }),
    );
  }
}
