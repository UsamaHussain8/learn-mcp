import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
// Each widget's single, self-contained HTML file, built by
// `npm run build:widgets` (scripts/build-widgets.ts) and bundled into the
// Worker as text. Nothing is fetched at run time.
import orderFormHtml from "../../dist-widgets/order-form.html?raw";
import ordersTableHtml from "../../dist-widgets/orders-table.html?raw";
import salesChartHtml from "../../dist-widgets/sales-chart.html?raw";
import taskStatusHtml from "../../dist-widgets/task-status.html?raw";

const BASE_URI = "ui://stockroom/";

// ui://stockroom/<version>/<file>. The version is the hash the build stamped
// into the HTML. Hosts may keep a widget they have read under its address, so a
// changed widget needs a new one, or people go on seeing the old widget.
function versionedUri(file: string, html: string): string {
  const version = /<meta name="widget-version" content="([0-9a-f]{12})"/.exec(html)?.[1];
  if (!version) throw new Error(`${file} has no version. Run npm run build:widgets.`);
  return `${BASE_URI}${version}/${file}`;
}

// The ui:// address of each widget. A tool points at one of these in its
// _meta.ui.resourceUri, and the host reads the resource to render the widget.
export const WIDGET_URIS = {
  ordersTable: versionedUri("orders-table.html", ordersTableHtml),
  salesChart: versionedUri("sales-chart.html", salesChartHtml),
  orderForm: versionedUri("order-form.html", orderFormHtml),
  taskStatus: versionedUri("task-status.html", taskStatusHtml),
};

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

  // Earlier addresses, for an old chat or a host whose saved tool list still
  // names one: any version of a known file gets today's widget, so it opens
  // instead of failing. Anything else is not found.
  server.registerResource(
    "Earlier widget versions",
    new ResourceTemplate(`${BASE_URI}{+path}`, { list: undefined }),
    { description: "A widget at an address from an earlier version of this server.", mimeType: RESOURCE_MIME_TYPE },
    async (uri) => {
      const file = /^ui:\/\/stockroom\/(?:[0-9a-f]{12}\/)?([a-z-]+\.html)$/.exec(uri.href)?.[1];
      const widget = file && WIDGETS.find((w) => w.uri.endsWith(`/${file}`));
      if (!widget) throw new ResourceNotFoundError(uri.href);
      return { contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { csp: {} } } }] };
    },
  );
}
