# Oracle against server

Made by `npm run verify:oracle` on 2026-12-29 14:59 UTC, against https://learn-mcp-step-17.usamahussain3.workers.dev/mcp, with the repository at d6afa90. Don't edit it by hand.

**17 of 17 comparisons match, over 15 cases.** Control: the order of 28 December is there for Company B.
Not compared here: case 16 (16 belongs to the browser check).

| Case | As | Tool call | Oracle | Server | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | A | `get_sales_summary {"group_by":"month","from":"2026-04-01","to":"2026-06-30"}` | 1567490.00 | 1567490.00 | match |
| 2 | A | `get_sales_summary {"group_by":"product","from":"2026-01-01","to":"2026-09-30","top":36}` | 724500.00 | 724500.00 | match |
| 3 | A | `answer_business_question {"question":"average_order_value","year":2026}` | 43020.81 | 43020.81 | match |
| 4 | A | `get_sales_summary {"group_by":"product","from":"2026-01-01","to":"2026-06-30","top":5}` | Oak Office Desk 588000.00; Ergonomic Mesh Chair 370000.00; Steel Filing Cabinet 322500.00; LED Desk Lamp 300300.00; Mobile Pedestal Drawer 192400.00 | Oak Office Desk 588000.00; Ergonomic Mesh Chair 370000.00; Steel Filing Cabinet 322500.00; LED Desk Lamp 300300.00; Mobile Pedestal Drawer 192400.00 | match |
| 5 | A | `get_sales_summary {"group_by":"customer","from":"2026-07-01","to":"2026-09-30","top":3}` | Data Darbar Stores 268900.00; Jinnah Stationers 168960.00; Khyber Decor 166900.00 | Data Darbar Stores 268900.00; Jinnah Stationers 168960.00; Khyber Decor 166900.00 | match |
| 6 | A | `answer_business_question {"question":"revenue_by_category","year":2026}` | Furniture 2588100.00; Storage 1533700.00; Lighting 791700.00; Office Supplies 421080.00 | Furniture 2588100.00; Storage 1533700.00; Lighting 791700.00; Office Supplies 421080.00 | match |
| 7 | A | `get_sales_summary {"group_by":"month","from":"2026-09-01","to":"2026-09-30"}` | 408790.00; 11 orders | 408790.00; 11 orders | match |
| 8 | A | `list_orders {"from":"2026-10-31","to":"2026-10-31","limit":50}` | 1105 45500.00 | 1105 45500.00 | match |
| 9 | A | `list_orders {"from":"2026-01-01","to":"2026-01-01","limit":50}` | 1001 13000.00 | 1001 13000.00 | match |
| 10 | A | `get_sales_summary {"group_by":"month","from":"2025-12-01","to":"2025-12-31"}` | 0.00; 0 orders | 0.00; 0 orders | match |
| 11 | A | `list_orders {"customer":"Hamid & Sons","from":"2026-01-01","to":"2026-12-31","limit":50}` | 7 orders; 2026-11-11; 36200.00 | 7 orders; 2026-11-11; 36200.00 | match |
| 12 | A | `answer_business_question {"question":"revenue_by_city","year":2026}` | 1247640.00 | 1247640.00 | match |
| 13 | A | `get_sales_summary {"group_by":"month","from":"2026-12-01","to":"2026-12-31"}` | 285850.00; 7 orders | 285850.00; 7 orders | match |
| 13 | B | `get_sales_summary {"group_by":"month","from":"2026-12-01","to":"2026-12-31"}` | 291310.00; 8 orders | 291310.00; 8 orders | match |
| 14 | A | `list_orders {"customer":"Jinnah Stationers","from":"2026-12-28","to":"2026-12-28","limit":50}` | none | none | match |
| 15 | A | `search_sales_policy {"question":"What is the biggest discount I can give a brand new customer?"}` | 20% | 20% | match |
| 15 | B | `search_sales_policy {"question":"What is the biggest discount I can give a brand new customer?"}` | 10% | 10% | match |
