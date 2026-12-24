package chat.veil.app;

import java.net.URI;
import java.util.Locale;

/**
 * Which site's passkeys a page may ask for through the app (VeilPasskey).
 *
 * A browser only lets a page use the passkeys of its own site. Credential Manager
 * cannot do that for the app: it sees the app asking, not the page, and allows any
 * site that names the app in its assetlinks.json, which by default is every Veil
 * server. So the app checks it here, with the browsers' rule: the site in the
 * request (WebAuthn's "relying party id") is the host the page came from, or a
 * parent domain of it. Without this, the page of one server could ask for a passkey
 * of another server the same person uses, and sign in there with the answer.
 */
final class PasskeyScope {

    private PasskeyScope() {}

    /** May a page from `origin` ("https://host" or "https://host:port") ask for the passkeys of `rpId`? */
    static boolean allowed(String origin, String rpId) {
        if (origin == null || rpId == null) return false;
        String host;
        try {
            URI u = new URI(origin);
            if (!"https".equalsIgnoreCase(u.getScheme())) return false;
            host = u.getHost();
        } catch (Exception e) {
            return false;
        }
        if (host == null || host.isEmpty()) return false;
        host = host.toLowerCase(Locale.ROOT);
        String id = rpId.toLowerCase(Locale.ROOT);
        // A host name as servers write it; a bare top-level name ("com") is nobody's site.
        if (!id.matches("[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+")) return false;
        return host.equals(id) || host.endsWith("." + id);
    }
}
