import type { ComputedRef } from "vue";
import type { ChatMessage, VeilClient } from "../../src/client/veil.js";

export type Msg = ChatMessage;
/** The open room's client (undefined while it loads). */
export type ClientRef = ComputedRef<VeilClient | undefined>;
