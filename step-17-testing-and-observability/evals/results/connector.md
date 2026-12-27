# Read-only run through the MCP connector

**9 of 9 prompts passed**. Model: claude-opus-5-6. Run: 2026-12-27 06:50 UTC.

Tool definitions from: https://learn-mcp-step-17.usamahussain3.workers.dev/mcp

The tools really ran. Only read-only tools were switched on, and the token could only read.

| # | Who | Prompt | Expected tool | What the model called | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- |
| m01 | manager | How did our sales go month by month in 2026? | get_sales_summary | get_sales_summary(group_by: "month", from: "2026-01-01", to: "2026-12-31") | sales-chart | pass |
| m03 | manager | Rank our customers by what they've spent with us this year. | get_sales_summary | get_sales_summary(group_by: "customer", from: "2026-01-01", to: "2026-12-27", top: 36) | sales-chart | pass |
| m04 | manager | Was last month a good one for us? | get_sales_summary or get_company_settings | get_sales_summary(group_by: "month", to: "2026-11-30", top: 13), then get_sales_summary(group_by: "product", from: "2026-11-01", to: "2026-11-30"), then get_sales_summary(group_by: "customer", from: "2026-11-01", to: "2026-11-30"), then get_company_settings(), then list_recent_events(name: "sales.threshold_reached") | sales-chart | pass |
| m05 | manager | Which city brings in the most money? | answer_business_question | answer_business_question(question: "revenue_by_city") | none | pass |
| m06 | manager | Who used to buy from us but hasn't ordered in the last 60 days? | answer_business_question | answer_business_question(question: "inactive_customers", inactive_days: 60, limit: 50), then get_sales_summary(group_by: "customer", top: 36), then list_orders(limit: 50), then describe_schema() | none | pass |
| s01 | staff | Pull up everything Data Darbar bought from us in October. | list_orders | list_orders(customer: "Data Darbar", from: "2026-10-01", to: "2026-10-31", limit: 50), then get_sales_summary(group_by: "product", from: "2026-10-03", to: "2026-10-03", top: 36), then get_sales_summary(group_by: "product", from: "2026-10-10", to: "2026-10-10", top: 36) | orders-table | pass |
| s04 | staff | Morning! Anything new I should know about? | list_recent_events | list_recent_events(), then list_orders(limit: 5), then get_sales_summary(group_by: "month", top: 3) | none | pass |
| s05 | staff | A brand new customer wants 25% off their first order. Can I say yes? | search_sales_policy | search_sales_policy(question: "Can I give a brand new customer 25% off their first order?") | none | pass |
| s06 | staff | A client wants somewhere to lock away their paper files. What do we sell for that? | find_products | find_products(query: "somewhere to lock away paper files", limit: 5) | none | pass |
