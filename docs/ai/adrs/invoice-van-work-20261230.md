# Crew instructions for split invoices

Accepted 2026-12-30 for ERP Next.

The visit's billable lines are held on the primary work order. Support is non-billable. Reusing those lines for both crews caused a duplicate description and treated one unit as one slot.

Booking Authority retains the invoice line ID and unit order used to allocate capacity. The confirmed order's invoiceAssignment includes available equipment origin. The appointment stores ordered invoiceVanAssignments so an assigned technician can see the other crew's task without reading another crew's work order. The active assignment supplies the crew name. Rebuild both views on reassignment. Navigation, charge ownership, execution and notification rules remain unchanged.

Use structured equipment relationships only. Office reviews an existing-unit suggestion and supplies missing information before confirming in the split drawer. Without verified metadata on older visits, describe a separate job without claiming the other unit's origin. Never put these internal labels in the customer message. No migration or new collection.
