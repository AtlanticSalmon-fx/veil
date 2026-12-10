import { ref } from "vue";

// When the app uses its one-column phone layout: a narrow window, or a phone
// turned sideways (an iPhone on its side is 844 wide but only ~390 tall, too
// short for the list and the chat side by side; docs/mobile-audit.md, M12).
// The CSS repeats this condition in its @media rules: keep them the same.
export const PHONE = "(max-width: 720px), (max-height: 500px) and (pointer: coarse)";
export const phoneQuery = window.matchMedia(PHONE);
export const isPhone = () => phoneQuery.matches;
/** Reactive: the layout switches when a phone is turned or a window resized. */
export const phone = ref(phoneQuery.matches);
phoneQuery.addEventListener("change", (e) => (phone.value = e.matches));
