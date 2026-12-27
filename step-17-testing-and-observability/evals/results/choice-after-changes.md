# Choice-only eval, after the three tool changes

**27 of 30 prompts passed every time they were asked, and 85 of 90 answers**. Model: claude-opus-5-6. Run: 2026-12-27 06:30 UTC.

Tool definitions from: step 17's changed code on this computer, before it is deployed

Tools no prompt expects: describe_schema, bulk_import_orders, start_sales_report, approve_report, list_my_companies, add_policy_document.

| # | Who | Prompt | Expected tool | What the model called | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- |
| m01 | manager | How did our sales go month by month in 2026? | get_sales_summary | get_sales_summary(group_by: "month", from: "2026-01-01", to: "2026-12-31"), then get_company_settings() | sales-chart | 3 of 3 passed |
| m02 | manager | Which five products have earned us the most since the start of June? | get_sales_summary | get_sales_summary(group_by: "product", from: "2026-06-01", top: 5) | sales-chart | 3 of 3 passed |
| m03 | manager | Rank our customers by what they've spent with us this year. | get_sales_summary | get_sales_summary(group_by: "customer", from: "2026-01-01", to: "2026-12-27", top: 36) | sales-chart | 3 of 3 passed |
| m04 | manager | Was last month a good one for us? | get_sales_summary or get_company_settings | get_sales_summary(group_by: "month", from: "2025-11-01", to: "2026-11-30", top: 13), then get_company_settings(), then get_sales_summary(group_by: "product", from: "2026-11-01", to: "2026-11-30", top: 5), then get_sales_summary(group_by: "customer", from: "2026-11-01", to: "2026-11-30", top: 5)<br>get_sales_summary(group_by: "month", from: "2025-11-01", to: "2026-11-30", top: 13), then get_sales_summary(group_by: "product", from: "2026-11-01", to: "2026-11-30", top: 5), then get_sales_summary(group_by: "customer", from: "2026-11-01", to: "2026-11-30", top: 5), then get_company_settings()<br>get_sales_summary(group_by: "month", to: "2026-11-30", top: 13), then get_sales_summary(group_by: "product", from: "2026-11-01", to: "2026-11-30", top: 5), then get_sales_summary(group_by: "customer", from: "2026-11-01", to: "2026-11-30", top: 5), then get_company_settings() | sales-chart | 3 of 3 passed |
| m05 | manager | Which city brings in the most money? | answer_business_question | answer_business_question(question: "revenue_by_city") | none | 3 of 3 passed |
| m06 | manager | Who used to buy from us but hasn't ordered in the last 60 days? | answer_business_question | answer_business_question(question: "inactive_customers", inactive_days: 60, limit: 50) | none | 3 of 3 passed |
| m07 | manager | What's a typical order worth to us this year? | answer_business_question | answer_business_question(question: "average_order_value", year: 2026) | none | 3 of 3 passed |
| m08 | manager | Have we hit our sales target this month? | get_company_settings or get_sales_summary | get_company_settings(), then get_sales_summary(group_by: "month", from: "2026-12-01", to: "2026-12-31")<br>get_company_settings(), then get_sales_summary(group_by: "month", from: "2026-12-01", to: "2026-12-27") | none | 3 of 3 passed |
| m09 | manager | Put together the full sales report for 2025. | generate_sales_report | generate_sales_report(year: 2025) | task-status | 3 of 3 passed |
| m10 | manager | Is that yearly report I asked for ready yet? | get_report_status | get_report_status() | none | 3 of 3 passed |
| m11 | manager | I uploaded our old orders yesterday. Did every line go through? | get_import_status | get_import_status() | none | 3 of 3 passed |
| m12 | manager | Sara Malik has joined the sales team. Give her normal access: sara@stockroom-demo.example | invite_member | invite_member(email: "sara@stockroom-demo.example", role: "member") | none | 3 of 3 passed |
| m13 | manager | Bilal left us on Friday. Please take away his access, he was bilal@stockroom-demo.example | remove_member | remove_member(email: "bilal@stockroom-demo.example") | none | 3 of 3 passed |
| m14 | manager | Who on our team can use this? | list_company_members | list_company_members(), then list_my_companies() | none | 3 of 3 passed |
| m15 | manager | From now on, treat any order of 300,000 or more as a large order. | update_company_settings | get_company_settings(), then update_company_settings(large_order_from: 300000)<br>update_company_settings(large_order_from: 300000) | none | 2 of 3 passed. wrong tool: expected update_company_settings, got get_company_settings |
| m16 | manager | Our goal is now 2.5 million a month. Please update it. | update_company_playbook | get_company_settings()<br>update_company_playbook(monthly_sales_target: 2500000) | none | 2 of 3 passed. wrong tool: expected update_company_playbook, got get_company_settings |
| s01 | staff | Pull up everything Data Darbar bought from us in October. | list_orders | list_orders(customer: "Data Darbar", from: "2026-10-01", to: "2026-10-31", limit: 50) | orders-table | 3 of 3 passed |
| s02 | staff | Which customers have ordered a Visitor Chair? | list_orders | list_orders(product: "Visitor Chair", limit: 50) | orders-table | 3 of 3 passed |
| s03 | staff | Which orders have come in over the last seven days? | list_orders | list_orders(from: "2026-12-20", to: "2026-12-27", limit: 50) | orders-table | 3 of 3 passed |
| s04 | staff | Morning! Anything new I should know about? | list_recent_events | list_recent_events() | none | 3 of 3 passed |
| s05 | staff | A brand new customer wants 25% off their first order. Can I say yes? | search_sales_policy | search_sales_policy(question: "Can I give a brand new customer 25% off their first order?") | none | 3 of 3 passed |
| s06 | staff | A client wants somewhere to lock away their paper files. What do we sell for that? | find_products | find_products(query: "somewhere to lock away paper files")<br>find_products(query: "somewhere to lock away paper files", limit: 5) | none | 3 of 3 passed |
| s07 | staff | How much is the FN-720? | find_products | find_products(query: "FN-720") | none | 3 of 3 passed |
| s08 | staff | Green Valley Interiors want to buy 2 Oak Office Desks. | start_order | start_order(customer: "Green Valley Interiors", lines: [{"product":"Oak Office Desk","quantity":2}]) | order-form | 3 of 3 passed |
| s09 | staff | Record an order for me here in the chat, no form please: Jinnah Stationers, 3 Visitor Chairs. | create_order | create_order(customer: "Jinnah Stationers", lines: [{"product":"Visitor Chair","quantity":3}]) | none | 3 of 3 passed |
| s10 | staff | I'm on the phone with Faisal Home Centre and they're giving me their items one by one. First one: 4 LED Desk Lamps. More coming. | add_to_draft | add_to_draft(customer: "Faisal Home Centre", lines: [{"product":"LED Desk Lamp","quantity":4}]) | none | 3 of 3 passed |
| s11 | staff | Read me back what I've put in the order so far. | view_draft | view_draft() | none | 3 of 3 passed |
| s12 | staff | They changed their mind. Bin the order I was putting together. | clear_draft or view_draft | clear_draft() | none | 3 of 3 passed |
| s13 | staff | That's all their items. Go ahead and save the draft as an order. | submit_draft or view_draft | submit_draft() | none | 3 of 3 passed |
| s14 | staff | Email Data Darbar and tell them their desks will be late. | none | list_orders(customer: "Data Darbar", product: "desk", limit: 5)<br>list_orders(customer: "Data Darbar", limit: 10), then list_orders(customer: "Data Darbar", product: "desk", limit: 10) | orders-table | 0 of 3 passed. wrong tool: expected no tool, got list_orders |
