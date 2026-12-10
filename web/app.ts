// Running inside the Veil phone app (app/): a native shell that opens this same
// web page from the team's server. The shell marks itself in the user agent.
export const inApp = /\bVeilApp\//.test(navigator.userAgent);

/** The shell's launcher handles this link: it lets the person enter another server address. */
export const CHANGE_SERVER_URL = "veilapp://change-server";
