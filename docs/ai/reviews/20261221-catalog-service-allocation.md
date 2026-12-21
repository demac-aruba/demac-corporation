# Review of service allocations and saved breakdown

## Review mode and scope

An independent reviewer inspected the editor, catalog preview, private policy reads, transaction writer, pricing authority and browser checks against 6bbf476. The writer still enforces admin, version, audit, idempotency and commercial feature controls. No new financial authority or public item fields.

## Findings

- The original error came from an empty audit reason. Build a factual reason for a zero-cost service from the entered percentages while retaining server validation.
- Do not transfer supplier costs and confirmations when changing a new draft's type. Preserve old service costs unless the operator explicitly removes them.
- A booking code or pricing hint can refer to the company BTU matrix even with an old base price. The summary and editor use the same check as the invoice preview. Withhold unconfirmed amounts.
- Exclude historical general supplies from both new service previews, consistent with dispatch replenishment. Keep existing issued allocations unchanged.

## Verification and decision

Independent review approved the corrected diff. The reviewer compared 175 combinations of pricing fields and codes against the server, including matrix and fixed-price cases. The 8 catalog and 3 line-price tests passed. Local Chromium exercised the real React editor and in-memory authorities for creation, revision, product costs, privacy, delayed response, failure and retry. The standalone catalog and allocation backend checks passed. Release remains subject to production compilation, repository checks and owner approval.

Residual limits are intentional. The panel represents the saved rate for one undiscounted unit. Invoiced amounts, discounts and cash receipts use their own dates, quantities and rules. Operators must refresh if another user changes the same record.
