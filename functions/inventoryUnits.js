'use strict';

// Shared by the catalog, warehouse and billing. Never infer a unit from a name.
function unitName(unit) {
  return typeof unit === 'string' ? unit.trim().toLowerCase().replace(/\.$/, '') : '';
}
const meters = new Set(['m','metro','metros','meter','meters','metre','metres']);
const pieces = new Set(['unidad','unidades','unit','units','u','un','ud','uds','und','unds','pieza','piezas','pza','pzas','piece','pieces','pc','pcs','ea','each']);
const isMeterUnit = unit => meters.has(unitName(unit));
const isPieceUnit = unit => pieces.has(unitName(unit));
module.exports = { isMeterUnit, isPieceUnit };
