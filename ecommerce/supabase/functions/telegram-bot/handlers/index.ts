// The bot's feature list. The FIRST handler whose matches() returns true wins,
// so order matters: button taps → commands → ongoing conversations → fallback.
//
// To add a feature: create handlers/myFeature.ts exporting a Handler,
// import it here and put it in the right place in the list.

import { addProduct } from "./addProduct.ts";
import { fallback } from "./fallback.ts";
import { openShop } from "./openShop.ts";
import { orderActions } from "./orderActions.ts";
import { productActions } from "./productActions.ts";
import { start } from "./start.ts";
import type { Handler } from "./types.ts";

export const handlers: Handler[] = [
  // Button taps
  productActions,
  orderActions,
  // Commands (these also cancel any conversation in progress)
  start,
  openShop,
  // Conversations and photos
  addProduct,
  // Always last
  fallback,
];
